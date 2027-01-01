import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { digestOf } from "../src/commands/bundle.js";
import { db, deployTask, gameLogs } from "../src/commands/tasks.js";
import { fakeFetch as answer, onlyProduction, type Call, type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, testContext } from "./helpers.js";

/** The game has production only; `calls` leaves out the look at its environments. */
const fakeFetch = (respond: (c: Call) => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const { fetch } = answer((c) => {
    const envs = onlyProduction(c);
    if (envs) return envs;
    calls.push(c);
    return respond(c);
  });
  return { fetch, calls };
};

const KEY = { EXWAVE_API_KEY: "exn_ci" };
const bytes = new TextEncoder().encode("eszip");
const bundler = async (_c: unknown, name: string) => ({ name, path: "", bytes, digest: digestOf(bytes) });

function game(toml: string, fns: string[] = []) {
  const ctx = testContext({ env: { ...KEY } });
  writeFileSync(join(ctx.cwd, "exwave.toml"), toml);
  for (const f of fns) {
    mkdirSync(join(ctx.cwd, "functions", f), { recursive: true });
    writeFileSync(join(ctx.cwd, "functions", f, "index.ts"), "export default {}");
  }
  return ctx;
}

describe("exwave deploy", () => {
  it("deploys the declared functions live", async () => {
    const ctx = game(`game = "${P1}"\n[functions]\nfolder = "functions"\n`, ["a", "b"]);
    const { fetch, calls } = fakeFetch(() => Response.json({ id: "d", version: 1, digest: digestOf(bytes), active: true }, { status: 201 }));
    ctx.fetch = fetch;
    await deployTask(ctx, [], { sourceVersion: "v1" }, { bundler, fetchImpl: fetch });
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([`https://api.exwave.net/v1/platforms/${P1}/functions/a/deployments`, `https://api.exwave.net/v1/platforms/${P1}/functions/b/deployments`]);
    expect(ctx.out.errors.join("\n")).toMatch(new RegExp(`\\* Deploying to ${P1}`));
    expect(ctx.out.lines.join("\n")).toMatch(/a: version 1 live/);
  });

  it("deploys nothing when the server part cannot go ahead", async () => {
    const ctx = game(`game = "${P1}"\n[functions]\nfolder = "functions"\n[server]\nfleet = "main"\n`, ["a"]);
    ctx.docker = async () => ({ code: 1, output: "Cannot connect to the Docker daemon" });
    const { fetch, calls } = fakeFetch(() => Response.json({}));
    ctx.fetch = fetch;
    await expect(deployTask(ctx, [], { yes: true }, { bundler, fetchImpl: fetch })).rejects.toThrow(/Docker is not running/);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("says when there is nothing to deploy, and refuses unknown parts", async () => {
    const ctx = game(`game = "${P1}"\n`);
    await expect(deployTask(ctx, [], {})).rejects.toThrow(/Nothing to deploy: exwave.toml declares no \[functions\]/);
    await expect(deployTask(ctx, ["everything"], {})).rejects.toThrow(/takes settings, functions, assets, server/);
  });
});

describe("exwave logs", () => {
  it("reads past lines with the game's filters", async () => {
    const ctx = game(`game = "${P1}"\n`);
    const { fetch, calls } = fakeFetch(() =>
      Response.json({ data: [{ time: "t2", labels: { level: "error" }, message: "second" }, { time: "t1", labels: { level: "info" }, message: "first" }], next_cursor: null }),
    );
    ctx.fetch = fetch;
    await gameLogs(ctx, { since: "1h", level: ["error"], player: "managed:42", server: "eu-1", fleet: ["ranked"] });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe(`/v1/platforms/${P1}/logs/query`);
    expect(url.searchParams.get("metadata.player_id")).toBe("managed:42");
    expect(url.searchParams.get("metadata.server")).toBe("eu-1");
    expect(url.searchParams.get("fleet")).toBe("ranked");
    expect(url.searchParams.get("level")).toBe("error");
    expect(url.searchParams.has("source")).toBe(false);
    expect(ctx.out.lines.map((l) => l.split(" ").at(-1))).toEqual(["first", "second"]);
  });

  it("follows by default", async () => {
    const ctx = game(`game = "${P1}"\n`);
    const { fetch, calls } = fakeFetch(
      () => new Response(`event: lines\ndata: {"lines":[{"time":"t","labels":{},"message":"live"}]}\n\n`, { headers: { "content-type": "text/event-stream" } }),
    );
    ctx.fetch = fetch;
    await gameLogs(ctx, {});
    expect(new URL(calls[0]!.url).pathname).toBe(`/v1/platforms/${P1}/logs/tail`);
    expect(ctx.out.lines.at(-1)).toMatch(/live$/);
  });

  it("points old logs subcommands to exwave api logs", async () => {
    const ctx = game(`game = "${P1}"\n`);
    expect(await main(["logs", "query"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(2);
    expect(ctx.out.errors.join("\n")).toMatch(/moved to "exwave api logs query"/);
  });
});

describe("exwave db", () => {
  const studio: FakeOrg = { key: "exn_cli", org: { id: "o", slug: "studio", name: "Studio" }, platforms: [{ id: P1, slug: "hollow-reach", name: "Hollow Reach" }] };

  function setup(dbs: unknown[], prompt?: ReturnType<typeof scriptedPrompt>) {
    const { fetch, calls } = fakeNexus([studio], (c) => {
      const path = new URL(c.url).pathname;
      if (path.endsWith("/postgresql/databases")) return Response.json({ data: dbs, next_cursor: null });
      if (path.endsWith("/connection")) return Response.json({ connection: { url: `postgresql://${path.split("/")[6]}` } });
      return undefined;
    });
    const ctx = testContext({ fetch, login: loginFor([studio]), prompt });
    writeFileSync(join(ctx.cwd, "exwave.toml"), `game = "hollow-reach"\n`);
    return { ctx, calls };
  }

  it("opens the only database's tables in Nexus", async () => {
    const { ctx } = setup([{ id: "db_1" }]);
    await db(ctx, ["open"], {});
    expect(ctx.opened).toEqual(["https://nexus.test/app/org/studio/platform/hollow-reach/postgresql/db_1/tables"]);
  });

  it("asks which database when there are several, and prints its URL", async () => {
    const prompt = scriptedPrompt([1]);
    const { ctx } = setup([{ id: "db_1", region: "fr-par" }, { id: "db_2", region: "nl-ams" }], prompt);
    await db(ctx, ["url"], {});
    expect(prompt.asked[0]).toBe("Which database? db_1 | db_2");
    expect(ctx.out.lines).toEqual(["postgresql://db_2"]);
  });

  it("names the databases without a terminal, and keeps import and export for later", async () => {
    const { ctx } = setup([{ id: "db_1" }, { id: "db_2" }]);
    await expect(db(ctx, ["url"], {})).rejects.toThrow(/2 databases: name one \(db_1, db_2\)/);
    await expect(db(ctx, ["export"], {})).rejects.toThrow(/not available yet/);
  });
});
