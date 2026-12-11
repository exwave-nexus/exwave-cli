import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { envList, envShow, envWrite, mergeDotenv, mergeEnvironment, use } from "../src/commands/env.js";
import { selectEnvironment } from "../src/environments.js";
import { bindRemote } from "../src/remote.js";
import { loadConfig } from "../src/config.js";
import { API, env, type FakeOrg, fakeNexus, loginFor, NEXUS, P1, P2, project, scriptedPrompt, testContext } from "./helpers.js";

const exwave: FakeOrg = {
  key: "exn_cli_exwave",
  org: { id: "org-1", slug: "exwave", name: "Exwave" },
  platforms: [{ id: P1, slug: "my-game", name: "My Game" }],
  envs: [
    env("dev", { owner: "org", references: [] }),
    env("dev", { owner: "user", references: [] }),
    env("staging", { owner: "org", isOrgDefault: true }),
    env("mine", { owner: "user" }),
    env("locked", { owner: "org", usable: false, unusableReason: { variableName: "DATABASE_URL", message: "needs the owner role" } }),
  ],
};
const other: FakeOrg = {
  key: "exn_cli_other",
  org: { id: "org-2", slug: "other", name: "Other" },
  platforms: [{ id: P2, slug: "my-game", name: "Other's game" }],
  envs: [env("dev"), env("prod", { isOrgDefault: true })],
};

function setup(orgs: FakeOrg[], over: Parameters<typeof testContext>[0] = {}) {
  const nexus = fakeNexus(orgs);
  const ctx = testContext({ fetch: nexus.fetch, login: loginFor(orgs), ...over });
  return { ctx, calls: nexus.calls };
}

describe("env selection (plan 3.3)", () => {
  it("takes --env, then EXWAVE_ENV, then .exwave/env.json, then the personal default, then the org default", async () => {
    const { ctx } = setup([exwave]);
    // Org default.
    expect((await selectEnvironment(ctx, {}))!.name).toBe("staging");
    // Personal default beats the org default.
    exwave.envs![3]!.isUserDefault = true;
    expect((await selectEnvironment(ctx, {}))!.name).toBe("mine");
    // .exwave/env.json beats defaults.
    writeFileSync(join(ctx.cwd, "exwave.json"), "{}");
    await use(ctx, "staging", {});
    expect((await selectEnvironment(ctx, {}))!.name).toBe("staging");
    // EXWAVE_ENV beats .exwave/env.json.
    ctx.env.EXWAVE_ENV = "mine";
    expect((await selectEnvironment(ctx, {}))!.name).toBe("mine");
    // --env beats everything.
    expect((await selectEnvironment(ctx, { env: "dev" }))!.name).toBe("dev");
    exwave.envs![3]!.isUserDefault = false;
  });

  it("uses a personal env over an org env with the same name, without asking", async () => {
    const { ctx } = setup([exwave], { prompt: scriptedPrompt() });
    const chosen = await selectEnvironment(ctx, { env: "dev" });
    expect(chosen!.owner).toBe("user");
    expect((ctx.prompt as ReturnType<typeof scriptedPrompt>).asked).toEqual([]);
  });

  it("applies the ambiguity rule across organizations", async () => {
    // No terminal: a clear failure naming the candidates and --org.
    const { ctx } = setup([exwave, other]);
    await expect(selectEnvironment(ctx, { env: "dev" })).rejects.toThrow(/exwave\/dev \(personal\), other\/dev\. Pass --org/);
    await expect(selectEnvironment(ctx, {})).rejects.toThrow(/several.*default env.*exwave\/staging, other\/prod/i);
    // --org settles it.
    expect((await selectEnvironment(ctx, { env: "dev", org: "other" }))!.org.slug).toBe("other");
    // One candidate: no question.
    expect((await selectEnvironment(ctx, { env: "prod" }))!.org.slug).toBe("other");
    // A terminal: asks.
    const prompt = scriptedPrompt([1]);
    const asked = setup([exwave, other], { prompt });
    expect((await selectEnvironment(asked.ctx, { env: "dev" }))!.org.slug).toBe("other");
    expect(prompt.asked[0]).toMatch(/Several organizations have an env named "dev"/);
  });

  it("refuses an unusable env, and points at Nexus when there is none", async () => {
    const { ctx } = setup([exwave], { prompt: scriptedPrompt() });
    await expect(selectEnvironment(ctx, { env: "locked" })).rejects.toThrow(/not usable by you: DATABASE_URL: needs the owner role/);
    await expect(selectEnvironment(ctx, { env: "nope" })).rejects.toThrow(/No environment named "nope".*https:\/\/nexus\.test\/app\/org\/exwave\/environments/);
    expect(ctx.opened).toEqual([`${NEXUS}/app/org/exwave/environments`]);
    const ci = setup([exwave]);
    await expect(selectEnvironment(ci.ctx, { env: "nope" })).rejects.toThrow(/No environment/);
    expect(ci.ctx.opened).toEqual([]); // not interactive: printed only
  });

  it("uses EXWAVE_API_KEY before the login", async () => {
    const ci: FakeOrg = { ...other, key: "exn_ci" };
    const { ctx, calls } = setup([exwave, ci], { env: { EXWAVE_API_KEY: "exn_ci" } });
    expect((await selectEnvironment(ctx, {}))!.name).toBe("prod");
    expect(new Set(calls.map((c) => c.headers.authorization))).toEqual(new Set(["Bearer exn_ci"]));
  });

  it("fails clearly without a login", async () => {
    const ctx = testContext();
    await expect(selectEnvironment(ctx, {})).rejects.toThrow(/not logged in/);
    expect(await selectEnvironment(ctx, {}, { optional: true })).toBeUndefined();
  });
});

describe("env list and show", () => {
  it("marks defaults, usability and the env this project uses", async () => {
    const { ctx } = setup([exwave, other]);
    await use(ctx, "mine", {});
    await envList(ctx, {});
    const out = ctx.out.lines.join("\n");
    expect(out).toMatch(/\*\s+mine\s+exwave\s+personal/);
    expect(out).toMatch(/staging\s+exwave\s+org\s+org\s+usable/);
    expect(out).toMatch(/locked.*not usable: DATABASE_URL: needs the owner role/);
  });

  it("shows references without values", async () => {
    const shown: FakeOrg = {
      ...exwave,
      envs: [
        env("dev", {
          references: [
            { variableName: "VITE_EXWAVE_PUBLISHABLE_KEY", kind: "publishable_key", platform: { id: P1, slug: "my-game" }, target: "local", localPort: 4011 },
            { variableName: "DATABASE_URL", kind: "postgresql_url", platform: { id: P1, slug: "my-game" }, target: "exwave", postgresqlRole: "app" },
          ],
        }),
      ],
    };
    const { ctx, calls } = setup([shown]);
    await envShow(ctx, "dev", {});
    const out = ctx.out.lines.join("\n");
    expect(out).toMatch(/VITE_EXWAVE_PUBLISHABLE_KEY\s+publishable_key\s+my-game\s+local:4011/);
    expect(out).toMatch(/DATABASE_URL\s+postgresql_url\s+my-game\s+exwave\s+app/);
    expect(calls.some((c) => c.url.endsWith("/resolve"))).toBe(false);
  });
});

describe(".exwave folder", () => {
  it("sits next to exwave.json, ignores itself, and is found from sub-folders", async () => {
    const root = project();
    const sub = join(root, "web", "src");
    mkdirSync(sub, { recursive: true });
    const { ctx } = setup([exwave], { cwd: sub });
    await use(ctx, "dev", {});
    expect(JSON.parse(readFileSync(join(root, ".exwave", "env.json"), "utf8"))).toEqual({ organization: "exwave", environment: "dev" });
    expect(readFileSync(join(root, ".exwave", ".gitignore"), "utf8")).toBe("*\n");
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    expect((await selectEnvironment(testContext({ ...ctx, cwd: root }), {}))!.name).toBe("dev");
    await use(ctx, undefined, { clear: true });
    expect(existsSync(join(root, ".exwave", "env.json"))).toBe(false);
  });

  it("uses the current folder without exwave.json, checks the env, and needs a terminal to pick", async () => {
    const { ctx } = setup([exwave]);
    await expect(use(ctx, "locked", {})).rejects.toThrow(/not usable/);
    await expect(use(ctx, undefined, {})).rejects.toThrow(/Name the env/);
    const prompt = scriptedPrompt([0]);
    const picked = setup([exwave], { prompt, cwd: ctx.cwd });
    await use(picked.ctx, undefined, {});
    // The org "dev" is hidden behind the personal one; "locked" is not offered.
    expect(prompt.asked[0]).not.toMatch(/locked/);
    expect(prompt.asked[0]?.match(/exwave\/dev/g)).toHaveLength(1);
    expect(existsSync(join(ctx.cwd, ".exwave", "env.json"))).toBe(true);
  });

  it("checks the organization saved in env.json", async () => {
    const { ctx } = setup([exwave]);
    mkdirSync(join(ctx.cwd, ".exwave"));
    writeFileSync(join(ctx.cwd, ".exwave", "env.json"), JSON.stringify({ organization: "gone", environment: "dev" }));
    await expect(selectEnvironment(ctx, {})).rejects.toThrow(/no access to organization "gone" \(from .exwave\/env.json/);
  });
});

describe("exwave run", () => {
  const withVars: FakeOrg = {
    ...exwave,
    values: { API_URL: "http://localhost:9000/" + P1, SECRET_LOOKING: "a b" },
    envs: [
      env("dev", {
        references: [
          { variableName: "API_URL", kind: "functions_url", platform: { id: P1, slug: "my-game" }, target: "exwave" },
          { variableName: "SECRET_LOOKING", kind: "publishable_key", platform: { id: P1, slug: "my-game" }, target: "exwave" },
        ],
      }),
    ],
  };

  it("replaces inherited variables with a one-line warning each", () => {
    const merged = mergeEnvironment({ API_URL: "old", SECRET_LOOKING: "a b", PATH: "/bin" }, [
      { name: "API_URL", value: "new", kind: "functions_url", platformId: P1, target: "exwave" },
      { name: "SECRET_LOOKING", value: "a b", kind: "publishable_key", platformId: P1, target: "exwave" },
    ], "dev");
    expect(merged.env).toMatchObject({ API_URL: "new", SECRET_LOOKING: "a b", PATH: "/bin" });
    expect(merged.warnings).toEqual(["API_URL from env dev replaces the value set in your shell."]);
  });

  it("runs the command with the env, passes its exit code, and sends the command name to Nexus", async () => {
    const { ctx, calls } = setup([withVars]);
    const script = `process.exit(process.env.API_URL === ${JSON.stringify(withVars.values!.API_URL)} && process.env.SECRET_LOOKING === "a b" ? 7 : 1)`;
    ctx.env = { ...process.env, API_URL: "shell" };
    const code = await main(["run", "--env", "dev", "--", process.execPath, "-e", script], ctx.cwd, ctx.env, ctx.out, ctx);
    expect(code).toBe(7);
    expect(ctx.out.errors).toContain("Warning: API_URL from env dev replaces the value set in your shell.");
    const resolve = calls.find((c) => c.url.endsWith("/environments/resolve"))!;
    expect(resolve.body).toEqual({ name: "dev", command: "run", cli_version: "0.2.0", hostname: "test-host" });
  });

  it("reports a signal as 128 + its number", async () => {
    const { ctx } = setup([withVars]);
    ctx.env = { ...process.env };
    const code = await main(["run", "--env", "dev", "--", process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"], ctx.cwd, ctx.env, ctx.out, ctx);
    expect(code).toBe(143);
  });
});

describe("exwave env write", () => {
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

  const withRefs: FakeOrg = {
    ...exwave,
    envs: [env("dev", { references: [{ variableName: "API_URL", kind: "functions_url", platform: { id: P1, slug: "my-game" }, target: "exwave" }] })],
  };

  it("asks before writing, fails without a terminal unless --yes", async () => {
    const { ctx } = setup([withRefs]);
    writeFileSync(join(ctx.cwd, ".env"), "OTHER=1\n");
    await expect(envWrite(ctx, { env: "dev" })).rejects.toThrow(/--yes/);
    expect(readFileSync(join(ctx.cwd, ".env"), "utf8")).toBe("OTHER=1\n");
    expect(ctx.out.errors).toContain("  + API_URL");

    const no = setup([withRefs], { cwd: ctx.cwd, prompt: scriptedPrompt([], [false]) });
    await expect(envWrite(no.ctx, { env: "dev" })).rejects.toThrow(/Not written/);

    const yes = setup([withRefs], { cwd: ctx.cwd, prompt: scriptedPrompt([], [true]) });
    await envWrite(yes.ctx, { env: "dev" });
    expect(readFileSync(join(ctx.cwd, ".env"), "utf8")).toBe("OTHER=1\nAPI_URL=dev:API_URL\n");

    const again = setup([withRefs], { cwd: ctx.cwd });
    await envWrite(again.ctx, { env: "dev", file: ".env.production", yes: true });
    expect(readFileSync(join(ctx.cwd, ".env.production"), "utf8")).toBe("API_URL=dev:API_URL\n");
    await envWrite(again.ctx, { env: "dev", file: ".env.production" });
    expect(again.ctx.out.lines.at(-1)).toMatch(/already has/);
  });
});

describe("platform commands (plan 3.4)", () => {
  const fnEnv: FakeOrg = {
    ...exwave,
    envs: [env("dev", { isUserDefault: true, references: [{ variableName: "FN", kind: "functions_url", platform: { id: P1, slug: "my-game" }, target: "local" }] })],
  };

  it("takes the platform from the env and the key of its organization", async () => {
    const { ctx } = setup([fnEnv, other]);
    const config = loadConfig(project(), {});
    await bindRemote(ctx, config, {});
    expect(config.platform).toBe(P1);
    expect(config.apiKey).toBe("exn_cli_exwave");
  });

  it("looks a slug up across organizations, with the ambiguity rule", async () => {
    const { ctx } = setup([exwave, other]);
    await expect(bindRemote(ctx, loadConfig(project(), {}, { platform: "my-game" }), {})).rejects.toThrow(/exwave\/my-game, other\/my-game/);
    const config = loadConfig(project(), {}, { platform: P2 });
    await bindRemote(ctx, config, {});
    expect(config.apiKey).toBe("exn_cli_other");
  });

  it("keeps EXWAVE_API_KEY and a UUID platform working without calling Nexus", async () => {
    const { ctx, calls } = setup([exwave], { env: { EXWAVE_API_KEY: "exn_ci", EXWAVE_PLATFORM: P1 } });
    const config = loadConfig(project(), ctx.env);
    await bindRemote(ctx, config, {});
    expect(config).toMatchObject({ platform: P1, apiKey: "exn_ci" });
    expect(calls).toHaveLength(0);
  });

  it("explains a missing platform", async () => {
    const { ctx } = setup([exwave]);
    await expect(bindRemote(ctx, loadConfig(project(), {}), {})).rejects.toThrow(/No platform.*--platform/);
  });
});

describe("Nexus errors", () => {
  it("names the variable Nexus reports, as the backend sends it", async () => {
    const { NexusApi } = await import("../src/nexus.js");
    const { fetch: f } = (await import("./helpers.js")).fakeFetch(() =>
      Response.json(
        { error: { code: "environment_not_usable", message: "You cannot resolve the owner role.", request_id: "req_1", details: { variable_name: "DATABASE_URL" } } },
        { status: 403 },
      ),
    );
    await expect(new NexusApi(API, "exn_x", f).resolve({ name: "dev", command: "run", cliVersion: "0.2.0", hostname: "h" })).rejects.toThrow(
      /403 environment_not_usable\): You cannot resolve the owner role\. \[request req_1\] \(variable DATABASE_URL\)/,
    );
  });
});
