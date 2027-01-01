import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { replaceTomlSection } from "../src/assets/toml.js";
import { main } from "../src/cli.js";
import { whenAvailable } from "../src/client.js";
import { digestOf } from "../src/commands/bundle.js";
import { settings, type SettingsReport } from "../src/commands/settings.js";
import { deployTask } from "../src/commands/tasks.js";
import { CliError, EXIT } from "../src/errors.js";
import { apiError, type Call, fakeFetch, onlyProduction, P1, scriptedPrompt, testContext } from "./helpers.js";

const LIVE = {
  database: { mongodb: false },
  player_groups: { "season-pass": { name: "Season pass" } },
  logs: { enabled: true, client_logs: false, client_logs_anonymous: false },
};
const change = { section: "logs" as const, text: "Turn logs from game clients on" };
const bytes = new TextEncoder().encode("eszip");

/** A game whose Exwave answers these reports, one per request about the settings. */
function game(toml: string, reports: Partial<SettingsReport>[] = [], answers: boolean[] | undefined = undefined) {
  const ctx = testContext({ env: { EXWAVE_API_KEY: "exn_ci" }, prompt: answers && scriptedPrompt([], answers) });
  const path = join(ctx.cwd, "exwave.toml");
  writeFileSync(path, toml);
  const log: string[] = [];
  const bodies: unknown[] = [];
  const { fetch } = fakeFetch((c: Call) => {
    const envs = onlyProduction(c);
    if (envs) return envs;
    const url = new URL(c.url);
    if (url.pathname.endsWith("/settings")) {
      if (c.method === "GET") return Response.json({ settings: LIVE });
      log.push(url.searchParams.get("preview") === "true" ? "preview" : "apply");
      bodies.push(c.body);
      return Response.json({ changes: [], notices: [], failures: [], waiting_for: null, ...reports.shift() });
    }
    if (c.method === "GET" && url.pathname.endsWith("/functions")) return Response.json({ data: [], next_cursor: null });
    if (c.method === "POST") {
      log.push("function");
      return Response.json({ id: "d", version: 1, digest: digestOf(bytes), active: true }, { status: 201 });
    }
    return apiError(404, "not_found");
  });
  ctx.fetch = fetch;
  const bundler = async (_c: unknown, name: string) => {
    log.push("build");
    return { name, path: "", bytes, digest: digestOf(bytes) };
  };
  return { ctx, log, bodies, path, text: () => readFileSync(path, "utf8"), said: () => ctx.out.errors.join("\n"), deploy: (parts: string[] = [], flags = {}) => deployTask(ctx, parts, flags, { bundler, fetchImpl: fetch }) };
}
const TOML = `game = "${P1}"\n\n[logs]\nclient_logs = true\n`;

describe("exwave deploy with settings", () => {
  it("says what changes, asks, and applies it before the functions", async () => {
    const g = game(TOML, [{ changes: [change] }, { changes: [change] }], [true]);
    mkdirSync(join(g.ctx.cwd, "functions", "a"), { recursive: true });
    writeFileSync(join(g.ctx.cwd, "functions", "a", "index.ts"), "export default {}");
    await g.deploy();
    expect(g.log).toEqual(["preview", "build", "apply", "function"]);
    expect(g.bodies[0]).toEqual({ logs: { client_logs: true } });
    expect(g.said()).toMatch(/Settings: 1 change[\s\S]*Turn logs from game clients on/);
  });

  it("changes nothing after a no, without an answer, or with --dry-run", async () => {
    const no = game(TOML, [{ changes: [change] }], [false]);
    await expect(no.deploy()).rejects.toThrow(/Cancelled: nothing was deployed/);
    const noTerminal = game(TOML, [{ changes: [change] }]);
    await expect(noTerminal.deploy()).rejects.toThrow(/Pass --yes/);
    const dry = game(TOML, [{ changes: [change] }]);
    await dry.deploy(["settings"], { dryRun: true });
    for (const g of [no, noTerminal, dry]) expect(g.log).toEqual(["preview"]);
  });

  it("asks nothing and sends nothing when all is live already", async () => {
    const g = game(TOML);
    await g.deploy(["settings"]);
    expect(g.log).toEqual(["preview"]);
    expect(g.said()).toMatch(/already live/);
  });

  it("goes on with a database that an earlier deploy created", async () => {
    const g = game(`game = "${P1}"\n[database]\n`, [{ waiting_for: "database" }, { waiting_for: "database" }, {}]);
    await g.deploy();
    expect(g.log).toEqual(["preview", "apply", "apply"]);
  });

  it("prints one answer with --json, and refuses a file without settings", async () => {
    const g = game(TOML, [{ changes: [change] }, { changes: [change] }]);
    g.ctx.out.json = true;
    await g.deploy([], { yes: true });
    expect(JSON.parse(g.ctx.out.lines.join("\n"))).toEqual({ changes: [change], notices: [] });
    await expect(game(`game = "${P1}"\n`).deploy(["settings"])).rejects.toThrow(/has no settings.*exwave settings pull/);
  });
});

describe("exwave settings pull", () => {
  it("adds what the game has and keeps the rest of the file", async () => {
    const g = game(`# My game\ngame = "${P1}"\n\n[run] # for the app\nDB = "database_url"\n`);
    await settings(g.ctx, ["pull"], {});
    expect(g.text()).toBe(`# My game
game = "${P1}"

[run] # for the app
DB = "database_url"

[database]
mongodb = false

[player_groups.season-pass]
name = "Season pass"

[logs]
enabled = true
client_logs = false
client_logs_anonymous = false
`);
    const before = g.text();
    await settings(g.ctx, ["pull"], {});
    expect(g.text()).toBe(before);
    expect(g.said()).toMatch(/already says what/);
  });

  it("takes only the sections it is given, and asks before it replaces one", async () => {
    const g = game(TOML, [], [false, true]);
    await settings(g.ctx, ["pull", "database"], {});
    expect(Object.keys(parse(g.text()))).toEqual(["game", "logs", "database"]);
    await expect(settings(g.ctx, ["pull", "logs"], {})).rejects.toThrow(/nothing was written/);
    await settings(g.ctx, ["pull", "logs"], {});
    expect(parse(g.text()).logs).toEqual(LIVE.logs);
    await expect(settings(g.ctx, ["pull", "servers"], {})).rejects.toThrow(/takes database, player_groups/);
  });

  it("has a help, and is the only command", async () => {
    const g = game(TOML);
    expect(await main(["settings", "--help"], g.ctx.cwd, g.ctx.env, g.ctx.out, g.ctx)).toBe(0);
    expect(g.ctx.out.lines.join("\n")).toMatch(/settings pull \[section/);
    expect(await main(["settings", "push"], g.ctx.cwd, g.ctx.env, g.ctx.out, g.ctx)).toBe(2);
  });
});

describe("a section of exwave.toml", () => {
  it("is replaced in place, with its tables, wherever they are", () => {
    const text = 'game = "a"\n\n[player_groups.old]\nname = "Old"\n\n# Logs of players\n[logs]\nenabled = true\n\n[player_groups.beta]\nname = "Beta"\n';
    expect(replaceTomlSection(text, "player_groups", { "season-pass": { name: 'The "pass"' } }, "exwave.toml")).toBe(
      'game = "a"\n\n[player_groups.season-pass]\nname = "The \\"pass\\""\n\n# Logs of players\n[logs]\nenabled = true\n',
    );
  });

  it("is never guessed when the file is written another way", () => {
    expect(() => replaceTomlSection('logs = { enabled = true }\n', "logs", { enabled: false }, "exwave.toml")).toThrow(/write this:\n\[logs\]\nenabled = false/);
  });
});

describe("whenAvailable", () => {
  const failed = (exitCode: number, retryAfter?: number) => Object.assign(new CliError("no", exitCode), { retryAfter });
  async function waits(...errors: CliError[]) {
    const slept: number[] = [];
    const result = whenAvailable(async (ms) => void slept.push(ms), async () => {
      const error = errors.shift();
      if (error) throw error;
      return "done";
    });
    return { result: await result.catch((e: unknown) => e), slept };
  }

  it("waits as long as Exwave asks when the key made too many requests", async () => {
    expect(await waits(failed(EXIT.rateLimited, 40), failed(EXIT.unavailable))).toEqual({ result: "done", slept: [40_000, 2_000] });
  });

  it("gives up on other errors, and on a wait of more than a minute", async () => {
    for (const error of [failed(EXIT.forbidden), failed(EXIT.rateLimited, 3600)]) {
      expect(await waits(error)).toEqual({ result: error, slept: [] });
    }
  });
});
