import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { mergeDotenv, mergeEnvironment } from "../src/commands/env.js";
import { deployTask } from "../src/commands/tasks.js";
import { targetName } from "../src/commands/target.js";
import { loadConfig, parseProjectFile } from "../src/config.js";
import { bindRemote, type BindOptions } from "../src/remote.js";
import { FakeAssets } from "./assets-fake.js";
import { apiError, type Call, envId, type FakeOrg, fakeNexus, loginFor, P1, P2, project, scriptedPrompt, testContext } from "./helpers.js";

const BOSS = { id: P1, slug: "boss-rush", name: "Boss Rush" };
const OTHER = { id: P2, slug: "other-game", name: "Other Game" };
const studio = (names: string[] = [], over: Partial<FakeOrg> = {}): FakeOrg => ({
  key: "exn_cli",
  org: { id: "org-1", slug: "studio", name: "Studio" },
  platforms: [BOSS, OTHER],
  envs: { "boss-rush": names },
  ...over,
});
const DEV = envId("boss-rush", "dev");
const STAGING = envId("boss-rush", "staging");

type Over = NonNullable<Parameters<typeof testContext>[0]>;

function setup(org: FakeOrg, over: Over & { toml?: string; extra?: (c: Call) => Response | undefined } = {}) {
  const { toml, extra, ...rest } = over;
  const nexus = fakeNexus([org], extra);
  const cwd = rest.cwd ?? project({ game: "boss-rush", text: toml });
  const ctx = testContext({ fetch: nexus.fetch, login: loginFor([org]), ...rest, cwd });
  const bind = async (flags: { platform?: string; env?: string } = {}, opts?: BindOptions) => {
    const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
    await bindRemote(ctx, config, flags, opts);
    return config;
  };
  const run = (...argv: string[]) => main(argv, ctx.cwd, ctx.env, ctx.out, ctx);
  return { ctx, calls: nexus.calls, bind, run };
}

const savedIn = (cwd: string) => join(cwd, ".exwave", "env.json");

describe("which environment a command uses", () => {
  it("takes --env, then EXWAVE_ENV, then exwave use", async () => {
    const { ctx, bind, run } = setup(studio(["dev", "staging"]));
    await run("use", "dev");
    expect((await bind()).platform).toBe(DEV);
    ctx.env.EXWAVE_ENV = "staging";
    expect((await bind()).platform).toBe(STAGING);
    const named = await bind({ env: "production" });
    expect(named.platform).toBe(P1);
    expect(targetName(named)).toBe("boss-rush, environment production");
  });

  it("stops when the game doesn't have the environment, and says where the name came from", async () => {
    const { ctx, bind } = setup(studio(["dev", "deleting:old"]));
    await expect(bind({ env: "qa" })).rejects.toThrow(/boss-rush has no environment qa\. It has: production, dev, old\. Create it with: exwave env create qa/);
    await expect(bind({ env: "old" })).rejects.toThrow(/old is being deleted/);
    ctx.env.EXWAVE_ENV = "qa";
    await expect(bind()).rejects.toThrow(/no environment qa \(from EXWAVE_ENV\)/);
  });

  it("never sends an [envs.dev] section without a game to production", async () => {
    const { bind } = setup(studio(), { toml: '[envs.dev.server]\nfleet = "small"\n' });
    await expect(bind({ env: "dev" })).rejects.toThrow(/has no environment dev/);
  });

  it("uses production without a question when the game has nothing else", async () => {
    const { bind } = setup(studio());
    const config = await bind();
    expect(config.platform).toBe(P1);
    expect(targetName(config)).toBe("boss-rush");
  });

  it("uses the only other environment on a computer", async () => {
    const { bind } = setup(studio(["dev", "deleting:old"]));
    const config = await bind();
    expect(config.platform).toBe(DEV);
    expect(targetName(config)).toBe("boss-rush, environment dev");
  });

  it("asks once when there are several, and remembers", async () => {
    const prompt = scriptedPrompt([1]);
    const { ctx, bind } = setup(studio(["dev", "staging"]), { prompt });
    expect((await bind()).platform).toBe(STAGING);
    expect(prompt.asked).toEqual(["Which environment? dev | staging | production"]);
    expect(JSON.parse(readFileSync(savedIn(ctx.cwd), "utf8"))).toEqual({ organization: "studio", environment: "staging" });
    expect((await bind()).platform).toBe(STAGING);
    expect(prompt.asked).toHaveLength(1);
  });

  it("stops without a terminal when there are several", async () => {
    const { bind } = setup(studio(["dev", "staging"]));
    await expect(bind()).rejects.toThrow(/several environments \(production, dev, staging\).*--env <name>.*exwave use/);
  });

  it("assumes nothing on a build machine, not even the only other one", async () => {
    const { ctx, bind } = setup(studio(["dev"]), { env: { CI: "true" } });
    await expect(bind()).rejects.toThrow(/boss-rush has several environments \(production, dev\)\. Say which one with --env/);
    expect((await bind({ env: "production" })).platform).toBe(P1);
    ctx.env.EXWAVE_ENV = "dev";
    expect((await bind()).platform).toBe(DEV);
    expect((await setup(studio(), { env: { CI: "true" } }).bind()).platform).toBe(P1);
  });

  it("goes to the other game that [envs.dev] names", async () => {
    const { bind } = setup(studio(["dev"]), { toml: '[envs.dev]\ngame = "other-game"\n' });
    for (const flags of [{ env: "dev" }, {}]) {
      const config = await bind(flags);
      expect([config.platform, targetName(config), config.envName]).toEqual([P2, "other-game", "dev"]);
    }
  });

  it("keeps exwave use to this folder's own game", async () => {
    const { bind, run } = setup(studio(["dev", "staging"]));
    await run("use", "staging");
    expect((await bind({ platform: "other-game" })).platform).toBe(P2);
    expect((await bind({ platform: "boss-rush" })).platform).toBe(STAGING);
  });

  it("takes an environment's own slug or ID as exactly that one", async () => {
    const { bind } = setup(studio(["dev", "staging"]));
    expect((await bind({ platform: "boss-rush--dev" })).platform).toBe(DEV);
    expect((await bind({ platform: DEV })).platform).toBe(DEV);
    await expect(bind({ platform: "boss-rush--dev", env: "staging" })).rejects.toThrow(/is the environment dev, and --env says staging/);
    await expect(bind({ platform: "boss-rush--nope" })).rejects.toThrow(/No platform "boss-rush--nope"/);
  });

  it("asks Nexus nothing for an ID in EXWAVE_GAME with an API key", async () => {
    const { calls, bind } = setup(studio(["dev"]), { env: { EXWAVE_API_KEY: "exn_cli", EXWAVE_GAME: P1, CI: "true" } });
    expect((await bind()).platform).toBe(P1);
    expect(calls).toHaveLength(0);
  });

  it("warns before a change with a key that can't see the environments, and stops when one was named", async () => {
    const org = studio(["dev"], { envsForbidden: true });
    const { ctx, bind } = setup(org, { env: { EXWAVE_API_KEY: "exn_cli", CI: "true" } });
    expect((await bind()).platform).toBe(P1);
    expect(ctx.out.errors).toEqual([]);
    expect((await bind({}, { changes: true })).platform).toBe(P1);
    expect(ctx.out.errors.join("\n")).toMatch(/can't see the environments of boss-rush, so this goes to production.*--env production/);
    await expect(bind({ env: "dev" })).rejects.toThrow(/give the key Read for Platform/);
    expect((await bind({ env: "production" })).platform).toBe(P1);
  });

  it("does not fall back to production without a login", async () => {
    const cwd = project({ game: P1 });
    const ctx = testContext({ cwd });
    const config = loadConfig(cwd, {}, { envName: "dev" });
    await expect(bindRemote(ctx, config, { env: "dev" })).rejects.toThrow(/Finding the environment dev \(from --env\) needs a login/);
  });
});

describe("commands in an environment", () => {
  it("sends API and functions commands there, and says so before a change", async () => {
    const answer = (c: Call) => (/\/(functions|variables)(\/|$)/.test(new URL(c.url).pathname) ? Response.json({ data: [], next_cursor: null }) : undefined);
    const { ctx, calls, run } = setup(studio(["dev"]), { extra: answer });
    expect(await run("api", "functions", "get", "hello", "--env", "dev")).toBe(0);
    expect(await run("api", "game-servers", "variables", "list", "--env", "dev")).toBe(0);
    expect(calls.filter((c) => c.url.includes("/functions") || c.url.includes("/variables")).every((c) => c.url.includes(DEV))).toBe(true);
    ctx.out.errors.length = 0;
    await run("api", "game-servers", "variables", "delete", "SPEED", "--yes");
    expect(ctx.out.errors[0]).toMatch(/boss-rush, environment dev/);
    expect(calls.at(-1)!.url).toContain(`/platforms/${DEV}/variables/SPEED`);
  });

  it("names the environment in the question before a deletion", async () => {
    const prompt = scriptedPrompt([], [false]);
    const { calls, run } = setup(studio(["dev"]), { prompt });
    expect(await run("api", "game-servers", "variables", "delete", "SPEED")).toBe(1);
    expect(prompt.asked[0]).toBe("Delete a game server variable (SPEED) in boss-rush, environment dev?");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("keeps billing and deletion on the game, and refuses them for one environment", async () => {
    const { ctx, calls, run } = setup(studio(["dev"]), { extra: (c) => (c.url.endsWith("/billing") || c.url.endsWith("/deletion") ? Response.json({}) : undefined) });
    await run("use", "dev");
    expect(await run("api", "billing", "get")).toBe(0);
    expect(calls.at(-1)!.url).toContain(`/platforms/${P1}/billing`);
    expect(await run("api", "platforms", "deletion", "--env", "dev")).toBe(2);
    expect(await run("api", "platforms", "delete", "--env", "dev", "--yes")).toBe(2);
    expect(await run("api", "platforms", "delete", "--game", "boss-rush--dev", "--yes")).toBe(2);
    expect(ctx.out.errors.join("\n")).toMatch(/about the whole game, not about dev/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("takes an address written in the path as it is", async () => {
    const { calls, run } = setup(studio(["dev", "staging"]));
    expect(await run("api", "GET", "/v1/platforms/boss-rush/services")).toBe(0);
    expect(calls.at(-1)!.url).toContain(`/platforms/${P1}/services`);
    expect(await run("api", "GET", "/v1/platforms/boss-rush--dev/services")).toBe(0);
    expect(calls.at(-1)!.url).toContain(`/platforms/${DEV}/services`);
  });

  it("deploys assets to the chosen environment, with the versions and lock file of the game", async () => {
    const cloud = await FakeAssets.start();
    try {
      const { ctx, run } = setup(studio(["dev"]), { toml: '[assets]\nfolders = ["Art"]\n' });
      const nexus = ctx.fetch;
      const sent: string[] = [];
      ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).includes("/assets/")) return nexus(input, init);
        sent.push(String(input));
        return cloud.fetch(input, init);
      }) as typeof fetch;
      mkdirSync(join(ctx.cwd, "Art"));
      writeFileSync(join(ctx.cwd, "Art", "hero.png"), "hero");
      writeFileSync(join(ctx.cwd, "exwave-assets.lock"), "");
      const code = await run("deploy", "assets", "--yes");
      expect(ctx.out.errors.join("\n")).toMatch(/Assets version 1 is live/);
      expect(code).toBe(0);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((url) => url.includes(`/platforms/${DEV}/`))).toBe(true);
      // The address says which environment: naming it too could only disagree.
      expect(cloud.calls.some((c) => c.body && typeof c.body === "object" && "environment" in c.body)).toBe(false);
      expect(cloud.live?.version).toBe(1);
      expect(ctx.out.errors.join("\n")).toMatch(/Deploying to boss-rush, environment dev/);
      expect(readFileSync(join(ctx.cwd, "exwave-assets.lock"), "utf8")).toMatch(/game = "boss-rush"\nversion = 1/);
    } finally {
      cloud.stop();
    }
  });

  it("asks for production to turn on Asset Storage, before a question about its location", async () => {
    const prompt = scriptedPrompt([]);
    const { ctx, calls, run } = setup(studio(["dev"]), {
      toml: '[assets]\nfolders = ["Art"]\n',
      prompt,
      extra: (c) => (c.url.includes("/assets/") ? apiError(404, "storage_not_enabled") : undefined),
    });
    mkdirSync(join(ctx.cwd, "Art"));
    writeFileSync(join(ctx.cwd, "Art", "hero.png"), "hero");
    expect(await run("assets", "push")).toBe(6);
    expect(ctx.out.errors.join("\n")).toMatch(/Turn it on once, for all its environments: exwave assets push --env production/);
    expect(prompt.asked).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("asks once for all parts of a deploy, also for a game named with --game", async () => {
    const prompt = scriptedPrompt([1]);
    const { ctx, calls } = setup(studio(["dev", "staging"]), {
      toml: '[server]\nfleet = "main"\n',
      cwd: undefined,
      prompt,
      extra: (c) => (c.url.includes("/fleets") ? apiError(403, "forbidden", "stop here") : undefined),
    });
    ctx.docker = async () => ({ code: 0, output: "" });
    await expect(deployTask(ctx, ["server"], { platform: "boss-rush" })).rejects.toThrow();
    expect(prompt.asked.filter((q) => q.startsWith("Which environment?"))).toHaveLength(1);
    const used = calls.filter((c) => /platforms\/[^/]+\/(images|fleets|registry)/.test(c.url));
    expect(used.every((c) => c.url.includes(STAGING))).toBe(true);
  });

  it("sets up GitHub deploys for production unless an environment is named", async () => {
    const { calls, run } = setup(studio(["dev"]), { extra: (c) => (c.url.endsWith("/github-connection") ? apiError(404, "github_not_connected") : undefined) });
    await run("functions", "ci", "status");
    expect(calls.at(-1)!.url).toContain(`/platforms/${P1}/functions/github-connection`);
    await run("functions", "ci", "status", "--env", "dev");
    expect(calls.at(-1)!.url).toContain(`/platforms/${DEV}/functions/github-connection`);
  });

  it("shows the environment in exwave status", async () => {
    const { ctx, run } = setup(studio(["dev"]));
    expect(await run("status")).toBe(0);
    expect(ctx.out.lines[0]).toBe("Boss Rush (boss-rush)  environment dev");
  });
});

describe("exwave env and exwave use", () => {
  it("lists the environments and marks the one used here", async () => {
    const { ctx, run } = setup(studio(["dev", "deleting:old"]));
    await run("env", "list");
    expect(ctx.out.lines.join("\n")).toMatch(/production\s+boss-rush\s+2026-12-01[\s\S]*dev\s+boss-rush--dev\s+2026-12-30[\s\S]*old.*being deleted/);
    ctx.out.lines.length = 0;
    await run("use", "production");
    ctx.out.lines.length = 0;
    await run("env", "list", "--json");
    expect(JSON.parse(ctx.out.lines.join("\n")).data[0]).toEqual({ name: "production", id: P1, slug: "boss-rush", state: "active", created_at: "2026-12-01T10:00:00.000Z", used_here: true });
  });

  it("creates one", async () => {
    const { ctx, calls, run } = setup(studio());
    expect(await run("env", "create", "dev")).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { name: "dev" } });
    expect(calls.at(-1)!.headers["idempotency-key"]).toBeTruthy();
    expect(ctx.out.errors.join("\n")).toMatch(/Created dev in boss-rush\. It starts empty\.\n.*exwave use dev/);
    expect(await run("env", "create")).toBe(2);
  });

  it("asks before deleting one, waits for it, and forgets it", async () => {
    let tries = 0;
    const extra = (c: Call) => {
      if (c.method !== "DELETE" || ++tries === 3) return undefined;
      return Response.json({ environment: { name: "dev", platform_id: DEV, state: "deleting" } }, { status: 202 });
    };
    const prompt = scriptedPrompt([], [false, true]);
    const { ctx, run } = setup(studio(["dev"]), { prompt, extra });
    await run("use", "dev");
    expect(await run("env", "delete", "dev")).toBe(1);
    expect(tries).toBe(0);
    expect(prompt.asked[0]).toMatch(/deletes dev of boss-rush with its game servers, database, functions, files and players\. It cannot be undone/);
    expect(await run("env", "delete", "dev")).toBe(0);
    expect(tries).toBe(3);
    expect(existsSync(savedIn(ctx.cwd))).toBe(false);
  });

  it("needs --yes without a terminal, and never deletes production or an unknown one", async () => {
    const { calls, run } = setup(studio(["dev"]));
    expect(await run("env", "delete", "dev")).toBe(2);
    expect(await run("env", "delete", "production", "--yes")).toBe(2);
    expect(await run("env", "delete", "qa", "--yes")).toBe(5);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("passes on what is in the way of a deletion", async () => {
    const { ctx, run } = setup(studio(["dev"]), { extra: (c) => (c.method === "DELETE" ? apiError(409, "deletion_blocked", "Remove the export first.") : undefined) });
    expect(await run("env", "delete", "dev", "--yes")).toBe(6);
    expect(ctx.out.errors.join("\n")).toMatch(/Remove the export first/);
  });

  it("checks the name in exwave use, and clears it", async () => {
    const { ctx, run } = setup(studio(["dev"]));
    expect(await run("use", "qa")).toBe(5);
    expect(await run("use", "dev")).toBe(0);
    expect(readFileSync(join(ctx.cwd, ".exwave", ".gitignore"), "utf8")).toBe("*\n");
    expect(await run("use", "--clear")).toBe(0);
    expect(existsSync(savedIn(ctx.cwd))).toBe(false);
    expect(await run("use")).toBe(2);
  });
});

const RUN = '[run]\nPUBLIC_KEY = "publishable_key"\nFUNCTIONS = "functions_url"\nDATABASE_URL = "database_url"\n';

describe("exwave run and exwave env write", () => {
  const script = "process.stdout.write('');process.exit(process.env.PUBLIC_KEY + '|' + process.env.FUNCTIONS + '|' + process.env.DATABASE_URL === process.env.WANTED ? 7 : 1)";

  it("gives the app the values of the chosen environment", async () => {
    const { ctx, run } = setup(studio(["dev"]), { toml: RUN });
    ctx.env = { ...process.env, CI: undefined, WANTED: `pk:boss-rush--dev|https://fn.test/${DEV}|postgresql://app@db/boss-rush--dev`, PUBLIC_KEY: "old" };
    expect(await run("run", "--", process.execPath, "-e", script)).toBe(7);
    expect(ctx.out.errors.join("\n")).toMatch(/Running with boss-rush, environment dev/);
    expect(ctx.out.errors.join("\n")).toMatch(/PUBLIC_KEY from boss-rush, environment dev replaces the value set in your shell/);
    ctx.env.WANTED = `pk:boss-rush|https://fn.test/${P1}|postgresql://app@db/boss-rush`;
    expect(await run("run", "--env", "production", "--", process.execPath, "-e", script)).toBe(7);
    expect(await run("run", "--", process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')")).toBe(143);
  });

  it("uses this computer's servers with --local, and the environment's database", async () => {
    const { ctx, run } = setup(studio(["dev"]), { toml: RUN });
    const key = Buffer.from(`1|http://localhost:4010|${DEV}`).toString("base64url");
    ctx.env = { ...process.env, CI: undefined, WANTED: `exw_pk_${key}|http://localhost:9000/${DEV}|postgresql://app@db/boss-rush--dev` };
    expect(await run("run", "--local", "--", process.execPath, "-e", script)).toBe(7);
    expect(ctx.out.errors.join("\n")).toMatch(/auth mock on port 4010 is not running\. Start it with: exwave auth serve --env dev/);
    expect(ctx.out.errors.join("\n")).toMatch(/exwave functions serve is not running on port 9000/);
  });

  it("reads only what [run] names, and stops when there is no database", async () => {
    const { calls, run } = setup(studio(), { toml: '[run]\nPUBLIC_KEY = "publishable_key"\n' });
    expect(await run("env", "write", "--yes")).toBe(0);
    expect(calls.some((c) => c.url.includes("/services"))).toBe(false);
    const none = setup(studio(["dev"], { noDatabase: true }), { toml: RUN });
    expect(await none.run("env", "write", "--yes")).toBe(5);
    expect(none.ctx.out.errors.join("\n")).toMatch(/boss-rush, environment dev has no database yet/);
  });

  it("shows the lines to add without [run], and checks them", async () => {
    const { ctx, run } = setup(studio());
    expect(await run("run", "--", "true")).toBe(2);
    expect(ctx.out.errors.join("\n")).toMatch(/has no \[run\] section[\s\S]*EXWAVE_PUBLISHABLE_KEY = "publishable_key"/);
    expect(() => parseProjectFile('[run]\nlower = "publishable_key"\n')).toThrow(/cannot be a variable's name/);
    expect(() => parseProjectFile('[run]\nSECRET = "abc"\n')).toThrow(/run\.SECRET must be one of/);
  });

  it("replaces inherited variables with a one-line warning each", () => {
    const merged = mergeEnvironment({ A: "old", B: "same", PATH: "/bin" }, [{ name: "A", value: "new" }, { name: "B", value: "same" }], "dev");
    expect(merged.env).toMatchObject({ A: "new", B: "same", PATH: "/bin" });
    expect(merged.warnings).toEqual(["A from dev replaces the value set in your shell."]);
  });

  it("merges into dotenv text, keeping other lines", () => {
    const before = "# mine\nKEEP=1\nexport API_URL=old\nSAME=x\n";
    const r = mergeDotenv(before, [
      { name: "API_URL", value: "https://functions-prod.exwave.net/p" },
      { name: "SAME", value: "x" },
      { name: "DATABASE_URL", value: "postgresql://u:p@h/db?sslmode=require&x=1" },
      { name: "QUOTE", value: "it's" },
    ]);
    expect(r.added).toEqual(["DATABASE_URL", "QUOTE"]);
    expect(r.changed).toEqual(["API_URL"]);
    expect(r.text).toBe(
      "# mine\nKEEP=1\nexport API_URL=https://functions-prod.exwave.net/p\nSAME=x\nDATABASE_URL='postgresql://u:p@h/db?sslmode=require&x=1'\nQUOTE=\"it's\"\n",
    );
  });

  it("asks before writing, and keeps other lines", async () => {
    const prompt = scriptedPrompt([], [false, true]);
    const { ctx, run } = setup(studio(["dev"]), { toml: '[run]\nPUBLIC_KEY = "publishable_key"\n', prompt });
    const file = join(ctx.cwd, ".env");
    writeFileSync(file, "OTHER=1\n");
    expect(await run("env", "write")).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("OTHER=1\n");
    expect(await run("env", "write")).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("OTHER=1\nPUBLIC_KEY=pk:boss-rush--dev\n");
    ctx.prompt = undefined;
    expect(await run("env", "write", "--file", ".env.production", "--env", "production")).toBe(1);
    expect(existsSync(join(ctx.cwd, ".env.production"))).toBe(false);
  });
});
