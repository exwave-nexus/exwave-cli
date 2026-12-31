import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { findCommand, parseCommandArgs } from "../src/commands/api.js";
import { COMMANDS, HAND_WRITTEN } from "../src/commands-table.js";
import { operation, OPERATIONS } from "../src/operations.js";
import { API, apiError, type Call, type FakeOrg, fakeFetch, fakeNexus, loginFor, P1, P2, tempDir, testContext } from "./helpers.js";

const ORG_A: FakeOrg = { key: "exn_a", org: { id: "org-a", slug: "studio-a", name: "Studio A" }, platforms: [{ id: P1, slug: "my-game", name: "My game" }] };
const ORG_B: FakeOrg = { key: "exn_b", org: { id: "org-b", slug: "studio-b", name: "Studio B" }, platforms: [{ id: P2, slug: "other-game", name: "Other" }] };

/** Runs `exwave …` against a fake api.exwave.net. */
async function run(argv: string[], opts: { orgs?: FakeOrg[]; env?: NodeJS.ProcessEnv; extra?: (c: Call, o: FakeOrg) => Response | undefined } = {}) {
  const orgs = opts.orgs ?? [ORG_A];
  const server = fakeNexus(orgs, opts.extra);
  const ctx = testContext({ fetch: server.fetch, login: opts.env?.EXWAVE_API_KEY ? null : loginFor(orgs), env: opts.env ?? {} });
  const code = await main(argv, ctx.cwd, ctx.env, ctx.out, ctx);
  return { code, out: ctx.out, calls: server.calls.filter((c) => !/\/v1\/(platforms|me)$/.test(new URL(c.url).pathname) || c.method !== "GET" || argv.includes("platforms")), all: server.calls, ctx };
}

describe("the command table", () => {
  it("gives every operation of the bundled spec a command, and only real ones", () => {
    const covered = new Set([...COMMANDS.map((c) => c.op), ...Object.keys(HAND_WRITTEN)]);
    const missing = OPERATIONS.map((o) => o.id).filter((id) => !covered.has(id));
    expect(missing).toEqual([]);
    for (const id of covered) expect(() => operation(id)).not.toThrow();
  });

  it("has no duplicate commands, and no command that is a prefix of another's arguments", () => {
    const names = COMMANDS.map((c) => c.words.join(" "));
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(COMMANDS.map((c) => c.op)).size).toBe(COMMANDS.length);
    for (const c of COMMANDS) expect(findCommand(c.words)!.entry).toBe(c);
  });
});

describe("API commands", () => {
  it("calls the operation with path arguments, body fields, an idempotency key and the login key of the platform's org", async () => {
    const { code, out, all } = await run(["api", "game-servers", "fleets", "rollouts", "create", "flt_1", "--platform", "my-game", "--oci-image-id", "img_2", "--expected-revision", "7", "--expected-active-rollout-id", "null", "--json"], {
      extra: (c) => (c.method === "POST" ? Response.json({ id: "rol_1", state: "running" }, { status: 201 }) : undefined),
    });
    expect(code).toBe(0);
    const call = all.find((c) => c.method === "POST")!;
    expect(call.url).toBe(`${API}/v1/platforms/${P1}/fleets/flt_1/rollouts`);
    expect(call.headers.authorization).toBe("Bearer exn_a");
    expect(call.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(call.body).toEqual({ oci_image_id: "img_2", expected_revision: "7", expected_active_rollout_id: null });
    expect(JSON.parse(out.lines.join("\n"))).toEqual({ id: "rol_1", state: "running" });
  });

  it("converts values by the field's type, and takes --data and --set", async () => {
    const { code, all } = await run(
      ["api", "game-servers", "fleets", "create", "--platform", P1, "--data", '{"name":"eu","settings":{"a":1}}', "--oci-image-id", "img", "--compute-units", "2", "--ports", '[{"name":"game","port":7777}]', "--set", "settings.b=true"],
      { extra: (c) => (c.method === "POST" ? Response.json({ id: "flt_1" }, { status: 201 }) : undefined) },
    );
    expect(code).toBe(0);
    expect(all.find((c) => c.method === "POST")!.body).toEqual({
      name: "eu",
      oci_image_id: "img",
      compute_units: 2,
      ports: [{ name: "game", port: 7777 }],
      settings: { a: 1, b: true },
    });
  });

  it("names missing required fields and arguments, and refuses unknown flags (exit 2)", async () => {
    let r = await run(["api", "game-servers", "fleets", "create", "--platform", P1, "--name", "eu"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/Missing --oci-image-id, --compute-units, --ports, --settings/);
    r = await run(["api", "game-servers", "fleets", "get", "--platform", P1]);
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/Usage: exwave api game-servers fleets get <fleet_id>/);
    r = await run(["api", "game-servers", "fleets", "list", "--platform", P1, "--colour"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/Unknown flag --colour/);
    r = await run(["api", "game-servers", "fleets", "launch"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.join("\n")).toMatch(/Unknown command "exwave api game-servers fleets launch". See: exwave api game-servers fleets --help/);
  });

  it("prints lists as tables, follows cursors with --all, and passes query flags", async () => {
    const pages: Record<string, unknown> = {
      "": { data: [{ id: "plr_1", email: "a@x.io", method: "email", created_at: "2026-12-01" }], next_cursor: "c2" },
      c2: { data: [{ id: "plr_2", email: "b@x.io", method: "email", created_at: "2026-12-02" }], next_cursor: null },
    };
    const extra = (c: Call) => {
      const u = new URL(c.url);
      return u.pathname.endsWith("/players") ? Response.json(pages[u.searchParams.get("cursor") ?? ""]) : undefined;
    };
    let r = await run(["api", "auth", "players", "list", "--platform", P1, "--search", "x.io", "--limit", "1"], { extra });
    expect(r.code).toBe(0);
    expect(r.out.lines[0]).toMatch(/^ID\s+EMAIL\s+CREATED_AT\s+METHOD$/);
    expect(r.out.lines[1]).toMatch(/^plr_1\s+a@x.io/);
    expect(r.out.errors.at(-1)).toBe("More: add --cursor c2, or --all for everything.");
    const first = new URL(r.all.find((c) => c.url.includes("/players"))!.url);
    expect(Object.fromEntries(first.searchParams)).toEqual({ search: "x.io", limit: "1" });

    r = await run(["api", "auth", "players", "list", "--platform", P1, "--all", "--json"], { extra });
    expect(JSON.parse(r.out.lines.join("\n")).data.map((p: { id: string }) => p.id)).toEqual(["plr_1", "plr_2"]);
  });

  it("asks for --yes before destructive commands", async () => {
    const extra = (c: Call) => (c.method === "DELETE" ? new Response(null, { status: 204 }) : undefined);
    let r = await run(["api", "postgres", "delete", "db_1", "--platform", P1], { extra });
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/--yes/);
    expect(r.all.some((c) => c.method === "DELETE")).toBe(false);
    r = await run(["api", "postgres", "delete", "db_1", "--platform", P1, "--yes"], { extra });
    expect(r.code).toBe(0);
    expect(r.all.find((c) => c.method === "DELETE")!.url).toBe(`${API}/v1/platforms/${P1}/postgresql/databases/db_1`);
    expect(r.out.lines).toEqual(["Done: Delete a PostgreSQL database."]);
  });

  it("maps API errors to exit codes, and prints them as JSON with --json", async () => {
    const answer = (status: number, code: string) => (c: Call) => (c.url.includes("/fleets/") ? apiError(status, code, `${code}!`) : undefined);
    const cases: [number, string, number][] = [
      [403, "permission_denied", 4],
      [404, "fleet_not_found", 5],
      [409, "revision_conflict", 6],
      [422, "invalid_request", 7],
      [429, "rate_limited", 8],
      [503, "unavailable", 9],
    ];
    for (const [status, code, exit] of cases) {
      const r = await run(["api", "game-servers", "fleets", "get", "flt_1", "--platform", P1], { extra: answer(status, code) });
      expect(r.code).toBe(exit);
      expect(r.out.errors.at(-1)).toMatch(new RegExp(`\\(${status} ${code}\\): ${code}!.* \\[request req_test\\]$`));
    }
    const r = await run(["api", "game-servers", "fleets", "get", "flt_1", "--platform", P1, "--json"], { extra: answer(404, "fleet_not_found") });
    expect(r.code).toBe(5);
    expect(JSON.parse(r.out.errors.at(-1)!)).toEqual({
      error: expect.objectContaining({ code: "fleet_not_found", message: expect.stringContaining("fleet_not_found!"), status: 404, request_id: "req_test", exit_code: 5 }),
    });
    const usage = await run(["api", "game-servers", "fleets", "get", "--json"]);
    expect(JSON.parse(usage.out.errors.at(-1)!).error).toMatchObject({ code: "usage", exit_code: 2 });
  });

  it("asks which organization when a call names no platform, and takes --org", async () => {
    const orgs = [ORG_A, ORG_B];
    let r = await run(["api", "platforms", "list"], { orgs });
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/several organizations: studio-a, studio-b\. Pass --org/);
    r = await run(["api", "platforms", "list", "--org", "studio-b"], { orgs });
    expect(r.code).toBe(0);
    expect(r.out.lines.join("\n")).toMatch(/other-game/);
    r = await run(["api", "platforms", "create", "--org", "studio-b", "--name", "New game", "--json"], {
      orgs,
      extra: (c) => (c.method === "POST" ? Response.json({ id: "p3", slug: "new-game", name: "New game" }, { status: 201 }) : undefined),
    });
    expect(r.code).toBe(0);
    const post = r.all.find((c) => c.method === "POST")!;
    expect(post.headers.authorization).toBe("Bearer exn_b");
    expect(post.body).toEqual({ name: "New game" });
  });

  it("uses EXWAVE_API_KEY and a platform UUID without looking anything up", async () => {
    const r = await run(["api", "billing", "credits", "--platform", P1], {
      env: { EXWAVE_API_KEY: "exn_a" },
      extra: (c) => (c.url.endsWith("/billing/credits") ? Response.json({ balance_minor: 1200, currency: "eur", period: { start: "a", end: "b" } }) : undefined),
    });
    expect(r.code).toBe(0);
    expect(r.all.map((c) => new URL(c.url).pathname)).toEqual([`/v1/platforms/${P1}/billing/credits`]);
    expect(r.out.lines).toEqual(["balance_minor: 1200", "currency: eur", "period:", "  start: a", "  end: b"]);
  });

  it("writes binary answers to --output", async () => {
    const dir = tempDir();
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const extra = (c: Call) => (c.url.endsWith("/document") ? new Response(pdf, { headers: { "content-type": "application/pdf" } }) : undefined);
    let r = await run(["api", "billing", "invoices", "pdf", "in_1", "--platform", P1], { extra });
    expect(r.code).toBe(2);
    expect(r.out.errors.at(-1)).toMatch(/application\/pdf: pass --output/);
    r = await run(["api", "billing", "invoices", "pdf", "in_1", "--platform", P1, "--output", join(dir, "in_1.pdf")], { extra });
    expect(r.code).toBe(0);
    expect([...readFileSync(join(dir, "in_1.pdf"))]).toEqual([...pdf]);
  });

  it("sends a raw file body with the type of its extension", async () => {
    const dir = tempDir();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "logo.png"), new Uint8Array([1, 2, 3]));
    const r = await run(["api", "auth", "branding", "logo", "set", "--platform", P1, "--file", join(dir, "logo.png")], {
      extra: (c) => (c.method === "PUT" ? Response.json({ logo_url: "https://cdn/x.png" }) : undefined),
    });
    expect(r.code).toBe(0);
    const put = r.all.find((c) => c.method === "PUT")!;
    expect(put.headers["content-type"]).toBe("image/png");
    expect(put.url).toBe(`${API}/v1/platforms/${P1}/managed-auth/branding/logo`);
  });

  it("formats Logs lines oldest first, and sends deepObject filters", async () => {
    const r = await run(["api", "logs", "query", "--platform", P1, "--level", "error", "--level", "warn", "--metadata", "match_id=m-42"], {
      extra: (c) =>
        c.url.includes("/logs/query")
          ? Response.json({ data: [{ time: "t2", labels: { level: "error" }, metadata: {}, message: "b" }, { time: "t1", labels: { level: "warn" }, metadata: {}, message: "a" }], next_cursor: null })
          : undefined,
    });
    expect(r.code).toBe(0);
    const u = new URL(r.all.find((c) => c.url.includes("/logs/query"))!.url);
    expect(u.searchParams.getAll("level")).toEqual(["error", "warn"]);
    expect(u.searchParams.get("metadata.match_id")).toBe("m-42");
    expect(r.out.lines).toEqual(["t1 WARN  a", "t2 ERROR b"]);
  });
});

describe("exwave api", () => {
  it("calls an operation by path or by id", async () => {
    const extra = (c: Call) => (c.url.includes("/fleets") ? Response.json({ data: [{ id: "flt_1", name: "eu" }], next_cursor: null }) : undefined);
    let r = await run(["api", "GET", `/v1/platforms/my-game/fleets?limit=5`, "--json"], { extra });
    expect(r.code).toBe(0);
    const u = new URL(r.all.find((c) => c.url.includes("/fleets"))!.url);
    expect(u.pathname).toBe(`/v1/platforms/${P1}/fleets`);
    expect(u.searchParams.get("limit")).toBe("5");
    r = await run(["api", "platforms.fleets.list", "--platform", P1], { extra });
    expect(r.out.lines.join("\n")).toMatch(/flt_1\s+eu/);
    r = await run(["api", "POST", "/v1/nowhere"]);
    expect(r.code).toBe(2);
  });

  it("lists every operation", async () => {
    const r = await run(["api", "list", "--json"]);
    const list = JSON.parse(r.out.lines.join("\n")) as { id: string; command: string }[];
    expect(list).toHaveLength(OPERATIONS.length);
    expect(list.find((o) => o.id === "platforms.postgresql.connection")!.command).toBe("exwave api postgres url");
    expect(list.find((o) => o.id === "functions.deployments.create")!.command).toBe("exwave functions deploy");
  });
});

describe("help", () => {
  it("lists the areas, the command's flags and the body fields", async () => {
    let r = await run(["--help"]);
    expect(r.out.lines[0]).toMatch(/api <service> <command>/);
    expect(r.out.lines[0]).toMatch(/Not in the API yet[\s\S]*Organization API keys/);
    r = await run(["api", "--help"]);
    expect(r.out.lines[0]).toMatch(/api auth\s+Auth:[\s\S]*api postgres\s+PostgreSQL databases/);
    r = await run(["api", "postgres"]);
    expect(r.out.lines[0]).toMatch(/api postgres url <database_id>\s+Get a database connection URL/);
    r = await run(["api", "game-servers", "fleets", "create", "--help"]);
    const help = r.out.lines[0]!;
    expect(help).toMatch(/Usage: exwave api game-servers fleets create \[flags\]/);
    expect(help).toMatch(/POST \/v1\/platforms\/\{platform\}\/fleets/);
    expect(help).toMatch(/--oci-image-id <string> \(required\)/);
    expect(r.all).toEqual([]);
  });

  it("keeps the hand-written functions commands at the top, and the API ones under api", async () => {
    let r = await run(["functions", "--help"]);
    expect(r.out.lines[0]).toMatch(/deploy \[name…\][\s\S]*exwave api functions --help/);
    r = await run(["api", "functions", "--help"]);
    expect(r.out.lines[0]).toMatch(/api functions get <name>/);
    expect(parseCommandArgs(operation("functions.get"), ["hello", "--json"]).positionals).toEqual(["hello"]);
  });
});

describe("fetch errors", () => {
  it("exits 9 when Exwave cannot be reached", async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError("connect ECONNREFUSED");
    });
    const ctx = testContext({ fetch, env: { EXWAVE_API_KEY: "exn_a" } });
    const code = await main(["api", "game-servers", "fleets", "list", "--platform", P1], ctx.cwd, ctx.env, ctx.out, ctx);
    expect(code).toBe(9);
    expect(ctx.out.errors.at(-1)).toMatch(/could not reach https:\/\/api.test/);
  });
});

describe("command tree", () => {
  it("groups commands by service, with help at every level", async () => {
    let r = await run(["auth", "--help"]);
    expect(r.out.lines[0]).toMatch(/auth serve[\s\S]*exwave api auth --help/);
    r = await run(["api", "auth", "--help"]);
    expect(r.out.lines[0]).toMatch(/Players:[\s\S]*api auth players lock <player_id>[\s\S]*api auth groups members add/);
    r = await run(["api", "auth", "groups"]);
    expect(r.out.lines[0]).toMatch(/^exwave api auth groups: Player groups/);
    expect(r.out.lines[0]).toMatch(/auth groups members remove <group_id> <player_key>/);
    r = await run(["help", "api", "game-servers", "fleets", "rollouts"]);
    expect(r.out.lines[0]).toMatch(/game-servers fleets rollouts pause <fleet_id> <rollout_id>/);
    r = await run(["api", "auth", "players", "launch"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.join("\n")).toMatch(/See: exwave api auth players --help/);
    r = await run(["functions", "--help"]);
    expect(r.out.lines[0]).toMatch(/functions redeploy <name…>/);
    r = await run(["functions", "secrets", "set", "A=b"]);
    expect(r.code).toBe(2);
    expect(r.out.errors.join("\n")).toMatch(/exwave api game-servers variables/);
  });

  it("points the old top-level API commands to exwave api", async () => {
    for (const argv of [["platforms", "list"], ["auth", "players", "list"], ["functions", "get", "hello"], ["logs", "query"]]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
      expect(r.out.errors.join("\n")).toContain(`moved to "exwave api ${argv.join(" ")}"`);
      expect(r.all).toEqual([]);
    }
  });

  it("gives every command a service first, and no command the words of a group", () => {
    const services = new Set(["platforms", "auth", "postgres", "functions", "logs", "assets", "player-files", "game-servers", "byos", "exports", "billing", "org", "me"]);
    const names = COMMANDS.map((c) => c.words.join(" "));
    for (const c of COMMANDS) expect(services).toContain(c.words[0]);
    for (const n of names) expect(names.some((m) => m.startsWith(`${n} `))).toBe(false);
  });
});
