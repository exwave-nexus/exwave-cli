import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Prompt } from "../src/context.js";
import { API, type Call, type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const ORG: FakeOrg = { key: "exn_a", org: { id: "org-a", slug: "studio-a", name: "Studio A" }, platforms: [{ id: P1, slug: "my-game", name: "My game" }] };
const DB = "0b6f2c56-3f6e-4c39-9a57-6a0b8a1f0c11";
const BASE = `${API}/v1/platforms/${P1}/postgresql/databases`;

function database(mongodb: { enabled: boolean; state: string | null }) {
  return {
    id: DB,
    platform_id: P1,
    region: "europe",
    tier: "xs",
    state: "ready",
    desired_state: "present",
    compute_state: "active",
    endpoint_hostname: "ep-1.eu.exwave.net",
    status_message: null,
    created_at: "2026-12-17T10:00:00Z",
    updated_at: "2026-12-17T10:00:00Z",
    deletion_requested_at: null,
    archive_expires_at: null,
    mongodb,
  };
}

const errorWith = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
  Response.json({ error: { code, message, request_id: "req_test", ...(details ? { details } : {}) } }, { status });

async function run(
  argv: string[],
  opts: { extra?: (c: Call) => Response | undefined; prompt?: Prompt; env?: NodeJS.ProcessEnv; ran?: { file: string; args: string[] }[] } = {},
) {
  const server = fakeNexus([ORG], (c) => opts.extra?.(c));
  const ctx = testContext({
    fetch: server.fetch,
    login: loginFor([ORG]),
    env: opts.env ?? {},
    prompt: opts.prompt,
    run: async (file, args) => {
      opts.ran?.push({ file, args });
      return 0;
    },
  });
  const code = await main(argv, ctx.cwd, ctx.env, ctx.out, ctx);
  const calls = server.calls.filter((c) => c.url.startsWith(BASE));
  return { code, out: ctx.out, calls };
}

describe("exwave api postgres create", () => {
  it("sends mongodb: true with --mongodb, and nothing without it", async () => {
    const extra = (c: Call) => (c.method === "POST" && c.url === BASE ? Response.json({ database: database({ enabled: true, state: "installing" }) }, { status: 202 }) : undefined);
    let r = await run(["api", "postgres", "create", "--platform", P1, "--mongodb", "--json"], { extra });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ mongodb: true });
    expect(JSON.parse(r.out.lines.join("\n")).database.mongodb).toEqual({ enabled: true, state: "installing" });

    r = await run(["api", "postgres", "create", "--platform", P1, "--tier", "s"], { extra });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ tier: "s" });
    expect(r.out.lines).toContain("    enabled: true");
    expect(r.out.lines).toContain("    state: installing");
  });
});

describe("exwave api postgres create --mongodb when MongoDB compatible is unavailable", () => {
  it("says to try later, as mongodb on does (exit code 6)", async () => {
    const extra = (c: Call) => (c.method === "POST" && c.url === BASE ? errorWith(409, "mongodb_unavailable", "Not now.") : undefined);
    let r = await run(["api", "postgres", "create", "--platform", P1, "--mongodb"], { extra });
    expect(r.code).toBe(6);
    expect(r.out.errors.at(-1)).toBe("Error: MongoDB compatible cannot be turned on right now. Try again later. [request req_test]");
    r = await run(["api", "postgres", "create", "--platform", P1, "--mongodb", "--json"], { extra });
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out.errors.at(-1)!).error).toMatchObject({ code: "mongodb_unavailable", status: 409, exit_code: 6 });
  });
});

describe("exwave api postgres list", () => {
  it("shows a MONGODB column, and the API's answer as is with --json", async () => {
    const answer = {
      data: [
        { ...database({ enabled: true, state: "ready" }) },
        { ...database({ enabled: false, state: null }), id: "db-2" },
        { ...database({ enabled: false, state: "removing" }), id: "db-3" },
      ],
      next_cursor: null,
    };
    const extra = (c: Call) => (c.method === "GET" && c.url.startsWith(BASE) ? Response.json(answer) : undefined);
    let r = await run(["api", "postgres", "list", "--platform", P1], { extra });
    expect(r.code).toBe(0);
    expect(r.out.lines[0]).toMatch(/^ID\s+STATE\s+REGION\s+CREATED_AT\s+TIER\s+COMPUTE_STATE\s+MONGODB$/);
    expect(r.out.lines[1]).toMatch(/active\s+ready$/);
    expect(r.out.lines[2]).toMatch(/^db-2 .*active\s+off$/);
    expect(r.out.lines[3]).toMatch(/^db-3 .*active\s+removing$/);

    r = await run(["api", "postgres", "list", "--platform", P1, "--json"], { extra });
    expect(JSON.parse(r.out.lines.join("\n"))).toEqual(answer);
  });
});

describe("exwave api postgres mongodb on|off", () => {
  const patched = (status: number, mongodb: { enabled: boolean; state: string | null }) => (c: Call) =>
    c.method === "PATCH" ? Response.json({ database: database(mongodb) }, { status, headers: { location: `${BASE}/${DB}` } }) : undefined;

  it("asks first, as the restart is visible to players; --yes skips the question", async () => {
    let r = await run(["api", "postgres", "mongodb", "on", DB, "--platform", P1], { extra: patched(202, { enabled: true, state: "installing" }) });
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/Your database restarts, which takes a few seconds\. Run again with --yes/);
    expect(r.calls.some((c) => c.method === "PATCH")).toBe(false);

    const prompt = scriptedPrompt([], [false]);
    r = await run(["api", "postgres", "mongodb", "on", DB, "--platform", P1], { prompt, extra: patched(202, { enabled: true, state: "installing" }) });
    expect(r.code).toBe(1);
    expect(prompt.asked[0]).toBe(`Turn MongoDB compatible on for database ${DB}? Your database restarts, which takes a few seconds.`);
    expect(r.calls.some((c) => c.method === "PATCH")).toBe(false);

    r = await run(["api", "postgres", "mongodb", "on", DB, "--platform", "my-game", "--yes"], { extra: patched(202, { enabled: true, state: "installing" }) });
    expect(r.code).toBe(0);
    const call = r.calls.find((c) => c.method === "PATCH")!;
    expect(call.url).toBe(`${BASE}/${DB}`);
    expect(call.body).toEqual({ mongodb: true });
    expect(r.out.lines).toEqual([
      `MongoDB compatible is turning on for database ${DB} (installing). Check with: exwave api postgres get ${DB}`,
      `Then connect: exwave api postgres connect ${DB} --mongodb`,
    ]);
  });

  it("turns it off, and says when nothing changed", async () => {
    let r = await run(["api", "postgres", "mongodb", "off", DB, "--platform", P1, "-y"], { extra: patched(202, { enabled: false, state: "removing" }) });
    expect(r.code).toBe(0);
    expect(r.calls.find((c) => c.method === "PATCH")!.body).toEqual({ mongodb: false });
    expect(r.out.lines).toEqual([`MongoDB compatible is turning off for database ${DB} (removing). Check with: exwave api postgres get ${DB}`]);

    r = await run(["api", "postgres", "mongodb", "off", DB, "--platform", P1, "--yes"], { extra: patched(200, { enabled: false, state: null }) });
    expect(r.out.lines).toEqual([`MongoDB compatible is already off for database ${DB}.`]);

    r = await run(["api", "postgres", "mongodb", "on", DB, "--platform", P1, "--yes", "--json"], { extra: patched(202, { enabled: true, state: "installing" }) });
    expect(JSON.parse(r.out.lines.join("\n")).database.mongodb).toEqual({ enabled: true, state: "installing" });
  });

  it("refuses to turn it off while collections exist: the count, and exit code 6", async () => {
    const extra = (c: Call) =>
      c.method === "PATCH" ? errorWith(409, "mongodb_collections_exist", "Delete the 3 collections first.", { collection_count: 3 }) : undefined;
    let r = await run(["api", "postgres", "mongodb", "off", DB, "--platform", P1, "--yes"], { extra });
    expect(r.code).toBe(6);
    expect(r.out.errors.at(-1)).toBe(
      `Error: Database ${DB} still has 3 MongoDB collections. Delete them first (exwave api postgres collections ${DB} lists them), then run this again.`,
    );

    r = await run(["api", "postgres", "mongodb", "off", DB, "--platform", P1, "--yes", "--json"], { extra });
    expect(r.code).toBe(6);
    const err = JSON.parse(r.out.errors.at(-1)!).error;
    expect(err).toMatchObject({ code: "mongodb_collections_exist", status: 409, exit_code: 6, details: { collection_count: 3 } });
  });

  it("says when MongoDB compatible cannot be turned on now", async () => {
    const extra = (c: Call) => (c.method === "PATCH" ? errorWith(409, "mongodb_unavailable", "Not now.") : undefined);
    const r = await run(["api", "postgres", "mongodb", "on", DB, "--platform", P1, "--yes"], { extra });
    expect(r.code).toBe(6);
    expect(r.out.errors.at(-1)).toBe("Error: MongoDB compatible cannot be turned on right now. Try again later. [request req_test]");
  });

  it("checks its arguments, and has help", async () => {
    let r = await run(["api", "postgres", "mongodb", "maybe", DB]);
    expect(r.code).toBe(2);
    r = await run(["api", "postgres", "mongodb", "on"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/Missing arguments/);
    r = await run(["api", "postgres", "mongodb", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out.lines.join("\n")).toMatch(/mongo\.eu\.exwave\.net:27017/);
    expect(r.out.lines.join("\n")).toMatch(/Change streams are not supported\./);
    r = await run(["api", "postgres", "create", "--help"]);
    expect(r.out.lines.join("\n")).toMatch(/--mongodb\n.*\n\s+Same roles and passwords as SQL\. Change streams are not supported\./);
    r = await run(["api", "postgres", "--help"]);
    expect(r.out.lines.join("\n")).toMatch(/postgres mongodb on <database_id>/);
    expect(r.out.lines.join("\n")).toMatch(/postgres collections <database_id>/);
  });
});

describe("exwave api postgres connect", () => {
  const SQL = "postgresql://app:pw@ep-1.eu.exwave.net/main?sslmode=require";
  const MONGO = `mongodb://app:pw@${DB}.mongo.eu.exwave.net:27017/main?tls=true&authMechanism=SCRAM-SHA-256`;
  const connection = (withMongo: boolean) => (c: Call) =>
    c.method === "POST" && c.url.endsWith("/connection")
      ? Response.json({
          connection: {
            role: (c.body as { role: string }).role,
            host: "ep-1.eu.exwave.net",
            port: 5432,
            database: "main",
            username: "app",
            password: "pw",
            sslmode: "require",
            url: SQL,
            ...(withMongo ? { mongodb_uri: MONGO } : {}),
          },
        })
      : undefined;

  function pathWith(...tools: string[]): string {
    const dir = tempDir("exwave-bin-");
    for (const t of tools) {
      writeFileSync(join(dir, t), "#!/bin/sh\n");
      chmodSync(join(dir, t), 0o755);
    }
    return dir;
  }

  it("prints the MongoDB URL for the role when it cannot open mongosh", async () => {
    const r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb", "--role", "read_only"], { extra: connection(true) });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ role: "read_only" });
    expect(r.out.lines).toEqual([MONGO]);
  });

  it("opens mongosh, or psql without --mongodb, when on PATH in a terminal", async () => {
    const ran: { file: string; args: string[] }[] = [];
    const bin = pathWith("mongosh", "psql");
    const prompt = scriptedPrompt();
    let r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb"], { extra: connection(true), prompt, ran, env: { PATH: bin } });
    expect(r.code).toBe(0);
    expect(ran).toEqual([{ file: join(bin, "mongosh"), args: [MONGO] }]);
    expect(r.out.lines).toEqual([]);

    r = await run(["api", "postgres", "connect", DB, "--platform", P1], { extra: connection(true), prompt, ran, env: { PATH: bin } });
    expect(r.calls[0]!.body).toEqual({ role: "app" });
    expect(ran[1]).toEqual({ file: join(bin, "psql"), args: [SQL] });

    r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb", "--print"], { extra: connection(true), prompt, ran, env: { PATH: bin } });
    expect(ran).toHaveLength(2);
    expect(r.out.lines).toEqual([MONGO]);

    r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb"], { extra: connection(true), prompt, ran, env: { PATH: pathWith() } });
    expect(ran).toHaveLength(2);
    expect(r.out.lines).toEqual([MONGO]);
    expect(r.out.errors.at(-1)).toMatch(/Install mongosh/);
  });

  it("says how to turn MongoDB compatible on when it is off", async () => {
    const r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb"], { extra: connection(false) });
    expect(r.code).toBe(6);
    expect(r.out.errors.at(-1)).toBe(`Error: MongoDB compatible is off for database ${DB}. Turn it on with: exwave api postgres mongodb on ${DB}`);
  });

  it("prints JSON, and checks the role", async () => {
    let r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--mongodb", "--json"], { extra: connection(true) });
    expect(JSON.parse(r.out.lines[0]!)).toEqual({ url: MONGO });
    r = await run(["api", "postgres", "connect", DB, "--platform", P1, "--role", "admin"], { extra: connection(true) });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });
});

describe("exwave api postgres collections", () => {
  it("lists collections with their documents and size", async () => {
    const extra = (c: Call) =>
      c.url.startsWith(`${BASE}/${DB}/collections`)
        ? Response.json({ data: [{ name: "players", document_count: 1200, size_bytes: 524288 }, { name: "saves", document_count: 3, size_bytes: 8192 }], next_cursor: null })
        : undefined;
    const r = await run(["api", "postgres", "collections", DB, "--platform", P1], { extra });
    expect(r.code).toBe(0);
    expect(r.out.lines[0]).toMatch(/^NAME\s+DOCUMENT_COUNT\s+SIZE_BYTES$/);
    expect(r.out.lines[1]).toMatch(/^players\s+1200\s+524288$/);
  });

  it("says how to turn MongoDB compatible on when it is off (exit code 6)", async () => {
    const extra = (c: Call) => (c.url.includes("/collections") ? errorWith(409, "mongodb_not_enabled", "MongoDB compatible is off.") : undefined);
    const r = await run(["api", "postgres", "collections", DB, "--platform", P1], { extra });
    expect(r.code).toBe(6);
    expect(r.out.errors.at(-1)).toMatch(/\(409 mongodb_not_enabled\).*Turn it on with: exwave api postgres mongodb on <database_id>/);
  });
});
