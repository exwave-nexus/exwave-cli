import { main } from "../src/cli.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectEngine, init, projectFileText, slugFrom } from "../src/commands/init.js";
import { ago, status } from "../src/commands/status.js";
import { parseProjectFile } from "../src/config.js";
import { type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const studio: FakeOrg = {
  key: "exn_cli_studio",
  org: { id: "org-1", slug: "studio", name: "Studio" },
  platforms: [
    { id: P1, slug: "hollow-reach", name: "Hollow Reach" },
    { id: "22222222-2222-4222-8222-222222222222", slug: "other-game", name: "Other game" },
  ],
};

function setup(over: Parameters<typeof testContext>[0] = {}) {
  const created: unknown[] = [];
  const { fetch, calls } = fakeNexus([studio], (c) => {
    if (c.method === "POST" && c.url.endsWith("/v1/platforms")) {
      created.push(c.body);
      const b = c.body as { name: string; slug: string };
      return Response.json({ platform: { id: "33333333-3333-4333-8333-333333333333", slug: b.slug, name: b.name, setup_state: "complete", plan: "free" } }, { status: 201 });
    }
    return undefined;
  });
  return { ctx: testContext({ fetch, login: loginFor([studio]), ...over }), calls, created };
}

describe("exwave init", () => {
  it("links a folder to a game picked from a list, and detects the engine", async () => {
    const prompt = scriptedPrompt([0, 0]);
    const { ctx } = setup({ prompt });
    mkdirSync(join(ctx.cwd, "Assets"));
    mkdirSync(join(ctx.cwd, "ProjectSettings"));
    const r = await init(ctx, {});
    expect(r.game.slug).toBe("hollow-reach");
    expect(r.engine).toBe("unity");
    expect(prompt.asked[0]).toBe("Which game is this folder for? Hollow Reach | Other game | Create a new game");
    const p = parseProjectFile(readFileSync(join(ctx.cwd, "exwave.toml"), "utf8"));
    expect(p).toEqual({ game: "hollow-reach", engine: "unity" });
    expect(ctx.out.errors.join("\n")).toMatch(/Linked this folder to Hollow Reach \(hollow-reach\) in studio/);
  });

  it("offers to connect AI agents at the end, through exwave init (no by default)", async () => {
    const prompt = scriptedPrompt([0, 0]);
    const { ctx } = setup({ prompt });
    expect(await main(["init"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(0);
    expect(prompt.asked.at(-1)).toBe("Connect your AI agents to Exwave?");
  });

  it("creates a new game when asked", async () => {
    const prompt = scriptedPrompt([2, 3], [], ["Sky Forge", "sky-forge"]);
    const { ctx, created } = setup({ prompt });
    const r = await init(ctx, {});
    expect(created).toEqual([{ name: "Sky Forge", slug: "sky-forge" }]);
    expect(r.game).toMatchObject({ slug: "sky-forge", created: true });
    expect(r.engine).toBe("other");
  });

  it("works without a terminal from flags, and names the flag it needs", async () => {
    const { ctx } = setup();
    await expect(init(ctx, {})).rejects.toThrow(/Pass --game <slug> \(one of: hollow-reach, other-game\)/);
    await expect(init(ctx, { game: "nope" })).rejects.toThrow(/Pass --create/);
    const r = await init(ctx, { game: "hollow-reach", engine: "godot" });
    expect(r.engine).toBe("godot");
    ctx.out.json = true;
    await expect(init(ctx, {})).rejects.toThrow(/already links this folder to the game hollow-reach/);
  });

  it("replaces an old exwave.json, keeping its game and functions folder", async () => {
    const { ctx } = setup();
    writeFileSync(join(ctx.cwd, "exwave.json"), JSON.stringify({ platform: "hollow-reach", functionsDir: "backend" }));
    const r = await init(ctx, {});
    expect(r.replaced).toBe(join(ctx.cwd, "exwave.json"));
    expect(existsSync(join(ctx.cwd, "exwave.json"))).toBe(false);
    expect(parseProjectFile(readFileSync(join(ctx.cwd, "exwave.toml"), "utf8"))).toMatchObject({ game: "hollow-reach", functions: { folder: "backend" } });
  });

  it("changes only the game line when --game relinks a folder", async () => {
    const { ctx } = setup();
    writeFileSync(join(ctx.cwd, "exwave.toml"), `# mine\ngame = "hollow-reach"\n\n[functions]\nfolder = "fn"\n`);
    await init(ctx, { game: "other-game" });
    expect(readFileSync(join(ctx.cwd, "exwave.toml"), "utf8")).toBe(`# mine\ngame = "other-game"\n\n[functions]\nfolder = "fn"\n`);
  });

  it("asks to sign in first, and needs a terminal for it", async () => {
    const { ctx } = setup({ login: null });
    await expect(init(ctx, { game: "hollow-reach" })).rejects.toThrow(/not signed in. Run exwave login first/);
  });

  it("runs the after-init hook (exwave mcp's question)", async () => {
    const { ctx } = setup();
    const seen: string[] = [];
    await init(ctx, { game: "hollow-reach" }, async (_c, r) => {
      seen.push(r.game.slug);
    });
    expect(seen).toEqual(["hollow-reach"]);
  });

  it("writes a project file that reads back", () => {
    expect(parseProjectFile(projectFileText({ game: "g", engine: "unreal", functionsFolder: "Backend" }))).toEqual({ game: "g", engine: "unreal", functions: { folder: "Backend" } });
    expect(slugFrom("Hollow Reach: Été!")).toBe("hollow-reach-ete");
    const d = tempDir();
    writeFileSync(join(d, "Game.uproject"), "{}");
    expect(detectEngine(d)).toBe("unreal");
  });
});

describe("exwave status", () => {
  const services = {
    services: {
      auth: { state: "ready" },
      postgresql: { state: "ready", database_id: "db_1" },
      asset_storage: { state: "missing" },
      private_servers: { available: false },
      runs_on: { available: false },
      ssh_enrollment: { available: false },
    },
  };

  it("shows each part's state, and the same as JSON", async () => {
    const { fetch } = fakeNexus([studio], (c) => {
      const path = new URL(c.url).pathname;
      if (path.endsWith("/services")) return Response.json(services);
      if (path.endsWith("/functions")) return Response.json({ data: [{ name: "grant-reward", updated_at: new Date(Date.now() - 2 * 3600_000).toISOString() }], next_cursor: null });
      if (path.endsWith("/postgresql/databases")) return Response.json({ data: [{ id: "db_1", state: "ready", mongodb: { enabled: true, state: "ready" } }], next_cursor: null });
      if (path.endsWith("/fleets")) return apiErrorForbidden();
      return undefined;
    });
    const ctx = testContext({ fetch, login: loginFor([studio]) });
    writeFileSync(join(ctx.cwd, "exwave.toml"), `game = "hollow-reach"\n`);
    const r = await status(ctx, {});
    expect(r.game).toEqual({ id: P1, slug: "hollow-reach", name: "Hollow Reach" });
    expect(r.servers.fleets).toBeNull();
    const text = ctx.out.lines.join("\n");
    expect(text).toMatch(/^Hollow Reach \(hollow-reach\)/);
    expect(text).toMatch(/\+ Sign-in\s+ready/);
    expect(text).toMatch(/\+ Database\s+ready, MongoDB compatible\s+db_1/);
    expect(text).toMatch(/\( \) Files\s+not set up/);
    expect(text).toMatch(/\+ Functions\s+1 deployed, last 2 hours ago\s+grant-reward/);
    expect(text).toMatch(/! Servers\s+unknown \(no answer, or no permission\)/);

    ctx.out.lines.length = 0;
    ctx.out.json = true;
    await status(ctx, {});
    expect(JSON.parse(ctx.out.lines.join("\n"))).toMatchObject({ functions: { count: 1, names: ["grant-reward"] }, files: { state: "missing" } });
  });

  it("says roughly how long ago", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    expect(ago("2026-12-20T11:59:30Z", now)).toBe("just now");
    expect(ago("2026-12-20T11:00:00Z", now)).toBe("1 hour ago");
    expect(ago("2026-12-17T12:00:00Z", now)).toBe("3 days ago");
  });
});

function apiErrorForbidden(): Response {
  return Response.json({ error: { code: "forbidden", message: "No permission", request_id: "r" } }, { status: 403 });
}
