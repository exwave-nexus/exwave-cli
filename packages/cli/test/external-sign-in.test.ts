import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { META_ERROR_HINTS, STEAM_ERROR_HINTS } from "../src/commands/external-token.js";
import { API, apiError, type Call, type FakeOrg, fakeFetch, fakeNexus, loginFor, P1, testContext } from "./helpers.js";

const ORG: FakeOrg = { key: "exn_a", org: { id: "org-a", slug: "studio-a", name: "Studio A" }, platforms: [{ id: P1, slug: "my-game", name: "My game" }] };
const KEY = "0123456789abcdef0123456789abcdef";

async function provider(name: "steam" | "meta", current: unknown, argv: string[], stdin?: string) {
  let saved: unknown;
  const server = fakeNexus([ORG], (c) => {
    if (c.url !== `${API}/v1/platforms/${P1}/auth-providers/${name}`) return undefined;
    if (c.method === "PUT") saved = c.body;
    return Response.json(current);
  });
  const ctx = testContext({ fetch: server.fetch, login: loginFor([ORG]), readStdin: () => stdin ?? "" });
  const code = await main(["api", "auth", "providers", name, ...argv, "--platform", "my-game"], ctx.cwd, ctx.env, ctx.out, ctx);
  return { code, saved, out: [...ctx.out.lines, ...ctx.out.errors].join("\n") };
}

async function exchange(argv: string[], respond: (c: Call) => Response, stdin?: string) {
  const server = fakeFetch(respond);
  const ctx = testContext({ fetch: server.fetch, readStdin: () => stdin ?? "" });
  const code = await main(["api", "auth", "tokens", ...argv, "--platform", P1], ctx.cwd, ctx.env, ctx.out, ctx);
  return { code, calls: server.calls, out: [...ctx.out.lines, ...ctx.out.errors].join("\n") };
}

describe("exwave api auth providers steam", () => {
  const empty = { enabled: false, app_ids: [], key_kind: null, key_set: false, key_updated_at: null };
  const stored = { enabled: true, app_ids: ["480"], key_kind: "publisher", key_set: true, key_updated_at: "2026-12-22T09:00:00.000Z" };

  it("stores the key from stdin and never prints it", async () => {
    const r = await provider("steam", empty, ["set", "--enabled", "--app-id", "480", "--key-kind", "personal", "--key-stdin"], `${KEY}\n`);
    expect(r.code).toBe(0);
    expect(r.saved).toEqual({ enabled: true, app_ids: ["480"], key_kind: "personal", key: KEY });
    expect(r.out).not.toContain(KEY);
  });

  it("changes only what the flags name", async () => {
    expect((await provider("steam", stored, ["set", "--app-id", "480", "--app-id", "481"])).saved).toEqual({ enabled: true, app_ids: ["480", "481"], key_kind: "publisher" });
    expect((await provider("steam", stored, ["set", "--disabled"])).saved).toEqual({ enabled: false, app_ids: ["480"], key_kind: "publisher" });
    expect((await provider("steam", empty, ["set", "--disabled"])).saved).toEqual({ enabled: false });
  });

  it("refuses an incomplete set, an empty stdin and --enabled with --disabled", async () => {
    for (const argv of [["set"], ["set", "--enabled"], ["set", "--app-id", "480"], ["set", "--app-id", "480", "--key-kind", "personal", "--key-stdin"], ["set", "--enabled", "--disabled"], ["get", "--enabled"]]) {
      const r = await provider("steam", empty, argv);
      expect([argv, r.code, r.saved]).toEqual([argv, 2, undefined]);
    }
  });
});

describe("exwave api auth providers meta", () => {
  const stored = { enabled: true, apps: [{ app_id: "1", secret_set: true, secret_updated_at: "2026-12-22T09:00:00.000Z" }] };

  it("adds an app with its secret from stdin and keeps the others", async () => {
    const r = await provider("meta", stored, ["set", "--secret-for", "2"], "the-new-app-secret\n");
    expect(r.code).toBe(0);
    expect(r.saved).toEqual({ enabled: true, apps: [{ app_id: "1" }, { app_id: "2", app_secret: "the-new-app-secret" }] });
    expect(r.out).not.toContain("the-new-app-secret");
  });

  it("keeps the named apps, and needs one to turn on", async () => {
    expect((await provider("meta", stored, ["set", "--app-id", "1", "--disabled"])).saved).toEqual({ enabled: false, apps: [{ app_id: "1" }] });
    expect((await provider("meta", { enabled: false, apps: [] }, ["set", "--enabled"])).code).toBe(2);
  });
});

describe("exwave api auth tokens steam and meta", () => {
  const answer = () => Response.json({ access_token: "a.b.c", token_type: "Bearer", expires_in: 900, player: { id: "ply_1" } });

  it("sends the proof to Exwave Auth without an API key", async () => {
    const steam = await exchange(["steam", "--app-id", "480", "--ticket", "-"], answer, "14000000ab\n");
    expect(steam.code).toBe(0);
    expect(steam.calls[0]).toMatchObject({ method: "POST", url: `https://auth.test/orbit/v1/platforms/${P1}/players/external/steam`, body: { app_id: "480", ticket: "14000000ab" } });
    expect(steam.calls[0]!.headers.authorization).toBeUndefined();
    expect(steam.out).toContain("expires in 900 s");

    const meta = await exchange(["meta", "--app-id", "1", "--user-id", "42", "--nonce", "proof"], answer);
    expect(meta.calls[0]).toMatchObject({ url: `https://auth.test/orbit/v1/platforms/${P1}/players/external/meta`, body: { app_id: "1", user_id: "42", nonce: "proof" } });
  });

  it("explains every error code", async () => {
    for (const [code, hint] of Object.entries(STEAM_ERROR_HINTS)) {
      const r = await exchange(["steam", "--app-id", "480", "--ticket", "14"], () => apiError(400, code));
      expect(r.out).toContain(hint);
    }
    for (const [code, hint] of Object.entries(META_ERROR_HINTS)) {
      const r = await exchange(["meta", "--app-id", "1", "--user-id", "42", "--nonce", "x"], () => apiError(400, code));
      expect(r.out).toContain(hint);
    }
  });

  it("needs the whole proof", async () => {
    for (const argv of [["steam", "--app-id", "480"], ["meta", "--app-id", "1", "--nonce", "x"]]) {
      const r = await exchange(argv, answer);
      expect(r.code).toBe(2);
      expect(r.calls).toHaveLength(0);
    }
  });
});
