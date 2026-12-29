import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Prompt } from "../src/context.js";
import { API, type Call, type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const STUDIO: FakeOrg = { key: "exn_a", org: { id: "o", slug: "studio", name: "Studio" }, platforms: [{ id: P1, slug: "hollow-reach", name: "Hollow Reach" }] };
const DB = "0b6f2c56-3f6e-4c39-9a57-6a0b8a1f0c11";
const BASE = `${API}/v1/platforms/${P1}/postgresql/databases`;

const coins = { name: "coins", type: "whole_number", start: 0, min: 0, max: null };
const cows = { name: "cows", type: "list", start: [], min: null, max: null };
const FILE = { exwave_objects: 1, objects: [{ name: "farm", fields: [coins, cows] }] };
const answer = (over: Record<string, unknown> = {}) => ({ revision: 7, applied: false, changes: [], only_here: [], conflicts: [], ...over });
const apiFailure = (status: number, code: string, details: unknown) => Response.json({ error: { code, message: code, request_id: "req_test", details } }, { status });

async function run(argv: string[], respond: (c: Call, path: string) => unknown, opts: { prompt?: Prompt; cwd?: string } = {}) {
  const server = fakeNexus([STUDIO], (c) => {
    if (c.method === "GET" && c.url.startsWith(BASE) && new URL(c.url).pathname.endsWith("/databases")) return Response.json({ data: [{ id: DB }], next_cursor: null });
    if (!c.url.startsWith(`${BASE}/${DB}/`)) return undefined;
    const r = respond(c, new URL(c.url).pathname.split(DB)[1]!);
    return r instanceof Response ? r : r === undefined ? undefined : Response.json(r);
  });
  const ctx = testContext({ fetch: server.fetch, login: loginFor([STUDIO]), prompt: opts.prompt, cwd: opts.cwd ?? tempDir() });
  const code = await main([...argv, "--game", "hollow-reach"], ctx.cwd, ctx.env, ctx.out, ctx);
  return { code, cwd: ctx.cwd, lines: ctx.out.lines, errors: ctx.out.errors, calls: server.calls.filter((c) => c.url.startsWith(`${BASE}/${DB}/`)) };
}

function folderWith(text = JSON.stringify(FILE)): string {
  const dir = tempDir();
  writeFileSync(join(dir, "objects.json"), text);
  return dir;
}

describe("exwave db migrations", () => {
  const own = { name: "20261229101500_add_player", source: "own", tool: "ef_core", at: "2026-12-29T10:15:00Z", result: "applied", error: null, changed_by: null };
  const nexus = { ...own, name: "Added mana to hero", source: "nexus", tool: null, changed_by: "Luc" };
  const failed = { ...own, name: "bad", tool: "prisma", at: null, result: "rolled_back", error: "syntax\n  error" };

  it("shows where each one comes from, its date and its result", async () => {
    const r = await run(["db", "migrations"], (_c, path) => (path === "/migrations" ? { data: [nexus, own, failed], next_cursor: null } : undefined));
    expect(r.code).toBe(0);
    expect(r.lines.map((l) => l.split(/ {2,}/))).toEqual([
      ["DATE (UTC)", "NAME", "FROM", "RESULT"],
      ["2026-12-29 10:15", "Added mana to hero", "Nexus (Luc)", "applied"],
      ["2026-12-29 10:15", "20261229101500_add_player", "EF Core", "applied"],
      ["-", "bad", "Prisma", "rolled back: syntax error"],
    ]);
  });

  it("stops at --limit and says that older ones exist", async () => {
    const r = await run(["db", "migrations", DB, "--limit", "1"], () => ({ data: [nexus, own], next_cursor: "c" }));
    expect(r.calls).toHaveLength(1);
    expect(r.lines).toHaveLength(2);
    expect(r.errors.at(-1)).toBe("Older ones exist. Show more with --limit 2.");
    expect((await run(["db", "migrations", "--limit", "x"], () => undefined)).code).toBe(2);
  });
});

describe("exwave db objects", () => {
  it("lists every page of objects with their fields", async () => {
    const respond = (c: Call) =>
      new URL(c.url).searchParams.get("cursor")
        ? { data: [{ name: "shop", fields: [], stored: 1000000, stored_is_minimum: true }], next_cursor: null, revision: 7 }
        : { data: [{ name: "farm", fields: [coins, cows], stored: 3, stored_is_minimum: false }], next_cursor: "p2", revision: 7 };
    let r = await run(["db", "objects"], respond);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual(["farm (3 stored)", "  coins  whole number  starts at 0, min 0", "  cows   list", "", "shop (at least 1000000 stored)"]);
    r = await run(["db", "objects", "list", DB, "--json"], respond);
    expect(JSON.parse(r.lines.join("\n")).data).toHaveLength(2);
  });

  it("shows the service's message alone when the game has its own exwave schema", async () => {
    const message = "This database already has a schema named exwave.";
    const r = await run(["db", "objects"], () => Response.json({ error: { code: "schema_name_taken", message, request_id: "req_test" } }, { status: 409 }));
    expect([r.code, r.lines]).toEqual([6, []]);
    expect(r.errors.at(-1)).toMatch(new RegExp(`^\\S ${message}$`));
  });

  it("exports to a file, or prints without one", async () => {
    const respond = (_c: Call, path: string) => (path === "/object-export" ? FILE : undefined);
    let r = await run(["db", "objects", "export", "out.json"], respond);
    expect(r.code).toBe(0);
    expect(readFileSync(join(r.cwd, "out.json"), "utf8")).toBe(`${JSON.stringify(FILE, null, 2)}\n`);
    r = await run(["db", "objects", "export"], respond);
    expect(JSON.parse(r.lines.join("\n"))).toEqual(FILE);
    r = await run(["db", "objects", "export", DB], respond);
    expect(JSON.parse(r.lines.join("\n"))).toEqual(FILE);
    expect(existsSync(join(r.cwd, DB))).toBe(false);
  });

  it("refuses unknown words and missing files", async () => {
    expect((await run(["db", "objects", "drop"], () => undefined)).code).toBe(2);
    expect((await run(["db", "objects", "import"], () => undefined)).code).toBe(2);
    expect((await run(["db", "objects", "import", "nope.json"], () => undefined)).code).toBe(2);
    expect((await run(["db", "objects", "import", "objects.json"], () => undefined, { cwd: folderWith("{") })).code).toBe(7);
  });
});

describe("exwave db objects import", () => {
  const changes = [
    { do: "create_object", object: "farm", fields: [coins, cows] },
    { do: "add_field", object: "hero", field: { name: "name", type: "text", start: "Bob", min: null, max: null } },
    { do: "change_field", object: "hero", before: coins, after: { ...coins, start: 5, min: null } },
  ];
  const plan = answer({ changes, only_here: [{ object: "hero", field: "zone" }, { object: "shop", field: null }] });
  const respond = (c: Call) => ((c.body as { dry_run: boolean }).dry_run ? plan : { ...plan, revision: 10, applied: true });
  const args = ["db", "objects", "import", "objects.json"];

  it("shows the changes, asks, then applies what was shown", async () => {
    const prompt = scriptedPrompt([], [true]);
    const r = await run(args, respond, { cwd: folderWith(), prompt });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      "+ farm: new object",
      "    coins: whole number, starts at 0, min 0",
      "    cows: list",
      '+ hero.name: text, starts at "Bob"',
      "~ hero.coins: start value from 0 to 5, min from 0 to none",
    ]);
    expect(r.errors.join("\n")).toMatch(/Only in hollow-reach, kept: hero\.zone, shop/);
    expect(prompt.asked).toEqual(["Import 3 changes into hollow-reach?"]);
    expect(r.calls.map((c) => c.body)).toEqual([
      { file: FILE, file_name: "objects.json", dry_run: true },
      { file: FILE, file_name: "objects.json", dry_run: false, expected_revision: 7 },
    ]);
  });

  it("imports nothing on no, without a terminal, or with --dry-run", async () => {
    let r = await run(args, respond, { cwd: folderWith(), prompt: scriptedPrompt([], [false]) });
    expect([r.code, r.calls.length]).toEqual([1, 1]);
    r = await run(args, respond, { cwd: folderWith() });
    expect([r.code, r.calls.length]).toEqual([2, 1]);
    expect(r.errors.at(-1)).toMatch(/--yes/);
    r = await run([...args, "--json"], respond, { cwd: folderWith(), prompt: scriptedPrompt([], [true]) });
    expect([r.code, r.calls.length]).toEqual([2, 1]);
    r = await run([...args, "--dry-run", "--yes"], respond, { cwd: folderWith() });
    expect([r.code, r.calls.length]).toEqual([0, 1]);
  });

  it("--yes skips the question, and --json prints the answer", async () => {
    const r = await run([...args, DB, "--yes", "--json"], respond, { cwd: folderWith() });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.lines.join("\n"))).toMatchObject({ applied: true, revision: 10 });
  });

  it("sends nothing more when there is nothing to change", async () => {
    const r = await run([...args, "--yes"], () => answer(), { cwd: folderWith() });
    expect([r.code, r.calls.length]).toEqual([0, 1]);
    expect(r.errors.at(-1)).toMatch(/hollow-reach already has everything in objects\.json/);
  });

  it("names every conflict and exits with 6", async () => {
    const conflicts = [
      { object: "hero", field: "zone", reason: "different_type", here: "text", in_file: "whole_number" },
      { object: "hero", field: "level", reason: "values_outside_limits", here: null, in_file: null },
    ];
    let r = await run([...args, "--yes"], () => answer({ conflicts }), { cwd: folderWith() });
    expect([r.code, r.calls.length]).toEqual([6, 1]);
    expect(r.errors.at(-1)).toContain("hero.zone is text in this game, but whole number in the file");
    expect(r.errors.at(-1)).toContain("hero.level has stored values outside the file's limits");
    r = await run([...args, "--yes", "--json"], () => answer({ conflicts }), { cwd: folderWith() });
    expect(JSON.parse(r.errors.at(-1)!).error).toMatchObject({ code: "import_conflict", exit_code: 6, details: { conflicts } });
  });

  it("says to run again when the objects changed after they were shown", async () => {
    const r = await run([...args, "--yes"], (c) => ((c.body as { dry_run: boolean }).dry_run ? plan : apiFailure(409, "objects_changed", { revision: 9 })), { cwd: folderWith() });
    expect(r.code).toBe(6);
    expect(r.errors.at(-1)).toMatch(/changed in the meantime, so nothing was imported/);
  });
});
