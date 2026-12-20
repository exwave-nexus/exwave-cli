import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { applyEosFlags } from "../src/commands/eos-provider.js";
import { EOS_ERROR_HINTS } from "../src/commands/eos-token.js";
import { API, apiError, type Call, type FakeOrg, fakeFetch, fakeNexus, loginFor, P1, testContext } from "./helpers.js";

const AUTH = "https://auth.test";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256", kid: "k1" })}.${b64(claims)}.c2ln`;

const ID_TOKEN = jwt({ iss: "https://api.epicgames.dev/auth/v1/oauth", sub: "0002puid", aud: "xyzClient", pfpid: "prod1", pfdid: "dep9", exp: 2_000_000_000 });
const PAT = jwt({ iss: "exwave-auth", sub: `eos:${P1}:0002puid`, auth_method: "eos", project_id: P1, exp: 2_000_000_900 });

async function exchange(argv: string[], respond: (c: Call) => Response) {
  const server = fakeFetch(respond);
  const ctx = testContext({ fetch: server.fetch });
  const code = await main(["api", "auth", "tokens", "eos", ...argv], ctx.cwd, ctx.env, ctx.out, ctx);
  return { code, out: ctx.out, calls: server.calls };
}

describe("exwave auth tokens eos", () => {
  it("posts the ID token to Exwave Auth's EOS endpoint and prints the token, player and claims", async () => {
    const { code, out, calls } = await exchange(["--platform", P1, "--id-token", ID_TOKEN], () =>
      Response.json({ access_token: PAT, token_type: "Bearer", expires_in: 900, player: { id: "ply_1", product_user_id: "0002puid" } }),
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${AUTH}/orbit/v1/platforms/${P1}/players/external/eos`);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.body).toEqual({ id_token: ID_TOKEN });
    const text = out.lines.join("\n");
    expect(text).toContain("expires in 900 s");
    expect(text).toContain(PAT);
    expect(text).toMatch(/product_user_id: +0002puid/);
    expect(text).toMatch(/auth_method: +eos/);
  });

  it("prints JSON with the decoded claims", async () => {
    const { code, out } = await exchange(["--platform", P1, "--id-token", ID_TOKEN, "--json"], () =>
      Response.json({ access_token: PAT, token_type: "Bearer", expires_in: 900, player: { id: "ply_1", product_user_id: "0002puid" } }),
    );
    expect(code).toBe(0);
    const body = JSON.parse(out.lines.join("\n"));
    expect(body).toMatchObject({ access_token: PAT, expires_in: 900, claims: { sub: `eos:${P1}:0002puid`, auth_method: "eos" } });
  });

  const cases: [string, number, number][] = [
    ["invalid_request", 400, 7],
    ["eos_not_enabled", 404, 5],
    ["invalid_token", 401, 3],
    ["id_token_expired", 401, 3],
    ["client_not_allowed", 403, 4],
    ["deployment_not_allowed", 403, 4],
    ["player_locked", 403, 4],
    ["rate_limited", 429, 8],
    ["eos_keys_unavailable", 503, 9],
  ];
  for (const [code, status, exit] of cases) {
    it(`explains ${code} (${status})`, async () => {
      const r = await exchange(["--platform", P1, "--id-token", ID_TOKEN], () => {
        const res = apiError(status, code, `Auth says ${code}`);
        if (status === 429) res.headers.set("retry-after", "12");
        return res;
      });
      expect(r.code).toBe(exit);
      const err = r.out.errors.join("\n");
      expect(err).toContain(`(${status} ${code})`);
      expect(err).toContain(EOS_ERROR_HINTS[code]!);
      if (code === "client_not_allowed") expect(err).toContain("aud=xyzClient");
      if (code === "deployment_not_allowed") expect(err).toContain("pfpid=prod1, pfdid=dep9");
      if (code === "rate_limited") expect(err).toContain("Retry in 12 s");
    });
  }

  it("reads Auth's code-only error body", async () => {
    const r = await exchange(["--platform", P1, "--id-token", "garbage"], () => Response.json({ error: "invalid_request" }, { status: 400 }));
    expect(r.code).toBe(7);
    expect(r.out.errors[0]).toMatch(/^Error: EOS token exchange failed \(400 invalid_request\)\.\n/);
  });

  it("keeps the error code with --json", async () => {
    const r = await exchange(["--platform", P1, "--id-token", ID_TOKEN, "--json"], () => apiError(403, "player_locked"));
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out.errors[0]!).error).toMatchObject({ code: "player_locked", status: 403, exit_code: 4 });
  });

  it("needs --id-token, and a platform", async () => {
    let r = await exchange(["--platform", P1], () => Response.json({}));
    expect(r.code).toBe(2);
    expect(r.out.errors[0]).toMatch(/Missing --id-token/);
    r = await exchange(["--id-token", ID_TOKEN], () => Response.json({}));
    expect(r.code).toBe(2);
    expect(r.out.errors[0]).toMatch(/No platform/);
    expect(r.calls).toHaveLength(0);
  });

  it("is listed in auth tokens --help", async () => {
    const ctx = testContext();
    await main(["api", "auth", "tokens", "--help"], ctx.cwd, ctx.env, ctx.out, ctx);
    expect(ctx.out.lines.join("\n")).toContain("auth tokens eos --id-token");
  });
});

describe("exwave auth providers eos", () => {
  const ORG: FakeOrg = { key: "exn_a", org: { id: "org-a", slug: "studio-a", name: "Studio A" }, platforms: [{ id: P1, slug: "my-game", name: "My game" }] };
  const current = { enabled: false, product_id: "prod1", client_ids: ["c1"], deployment_ids: ["d1", "d2"] };

  async function run(argv: string[]) {
    let saved: unknown;
    const server = fakeNexus([ORG], (c) => {
      if (new URL(c.url).pathname !== `/v1/platforms/${P1}/auth-providers/eos`) return undefined;
      if (c.method === "GET") return Response.json(current);
      if (c.method === "PUT") {
        saved = c.body;
        return Response.json(c.body);
      }
      return undefined;
    });
    const ctx = testContext({ fetch: server.fetch, login: loginFor([ORG]) });
    const code = await main(["api", "auth", "providers", "eos", ...argv], ctx.cwd, ctx.env, ctx.out, ctx);
    return { code, out: ctx.out, saved, calls: server.calls.filter((c) => c.url.includes("auth-providers")) };
  }

  it("gets the settings", async () => {
    const r = await run(["get", "--platform", "my-game", "--json"]);
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${API}/v1/platforms/${P1}/auth-providers/eos`]);
    expect(r.calls[0]!.headers.authorization).toBe("Bearer exn_a");
    expect(JSON.parse(r.out.lines.join("\n"))).toEqual(current);
  });

  it("set changes only what the flags name, and takes repeated IDs", async () => {
    const r = await run(["set", "--platform", "my-game", "--enabled", "--client-id", "c2", "--client-id", "c3"]);
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.method)).toEqual(["GET", "PUT"]);
    expect(r.saved).toEqual({ enabled: true, product_id: "prod1", client_ids: ["c2", "c3"], deployment_ids: ["d1", "d2"] });
  });

  it("refuses set with nothing to change, and --enabled with --disabled", async () => {
    expect((await run(["set", "--platform", "my-game"])).code).toBe(2);
    expect(() => applyEosFlags(current, { enabled: true, disabled: true })).toThrow(/not both/);
    expect(applyEosFlags(current, { disabled: true })).toEqual({ ...current, enabled: false });
  });

  it("is listed in api auth --help", async () => {
    const ctx = testContext();
    await main(["api", "auth", "--help"], ctx.cwd, ctx.env, ctx.out, ctx);
    const help = ctx.out.lines.join("\n");
    expect(help).toContain("auth providers eos get");
    expect(help).toContain("auth tokens eos --id-token");
  });
});
