import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockAuth, startMockServer } from "@exwave-nexus/auth-mock";
import { describe, expect, it } from "vitest";
import { b64url, createHandler, devPlayer, Jwks, PAT_AUDIENCE, PAT_ISSUER, route } from "../runtime/main/lib.js";
import { authServe, planAuthServe } from "../src/commands/auth-serve.js";
import { planServe } from "../src/commands/serve.js";
import { loadConfig } from "../src/config.js";
import { checkAuthMock, checkFunctionsServe } from "../src/local-check.js";
import { envId, type FakeOrg, fakeFetch, fakeNexus, loginFor, P1, P2, project, testContext } from "./helpers.js";

const refused = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;

describe("local server checks (plan 8)", () => {
  it("warns when the auth mock or functions serve does not answer", async () => {
    expect(await checkAuthMock(refused, 4010, P1, "dev")).toBe("The auth mock on port 4010 is not running. Start it with: exwave auth serve --env dev");
    expect(await checkFunctionsServe(refused, 9000, P1, undefined)).toBe("exwave functions serve is not running on port 9000. Start it with: exwave functions serve");
  });

  it("gives up after the timeout", async () => {
    const hanging = ((_u: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const started = Date.now();
    expect(await checkAuthMock(hanging, 4010, P1, "dev", 50)).toMatch(/not running/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("checks the platform a real auth mock serves", async () => {
    const server = await startMockServer({ port: 0, platformId: P2, log: () => {} });
    try {
      expect(await checkAuthMock(fetch, server.port, P2, "dev")).toBeUndefined();
      expect(await checkAuthMock(fetch, server.port, P1, "dev")).toBe(
        `The auth mock on port ${server.port} serves platform ${P2}, not ${P1}. Restart it with: exwave auth serve --env dev`,
      );
    } finally {
      await server.close();
    }
  });

  it("checks the platform functions serve runs", async () => {
    const { fetch: f } = fakeFetch(() => Response.json({ platformId: P2 }));
    expect(await checkFunctionsServe(f, 9000, P1, "dev")).toMatch(/serves platform 2222.*not 1111/);
    expect(await checkFunctionsServe(f, 9000, P2, "dev")).toBeUndefined();
  });
});

describe("local main worker", () => {
  it("routes platform-prefixed and short paths, and the health route", async () => {
    expect(route("/_exwave/health", P1)).toEqual({ kind: "health" });
    expect(route(`/${P1}/grant-reward/a/b`, P1)).toEqual({ kind: "function", fn: "grant-reward", rest: ["a", "b"] });
    expect(route(`/${P1.toUpperCase()}/hello`, P1)).toEqual({ kind: "function", fn: "hello", rest: [] });
    expect(route("/hello/x", P1)).toEqual({ kind: "function", fn: "hello", rest: ["x"] });
    const other = route(`/${P2}/hello`, P1);
    expect(other.kind === "error" && other.response.status).toBe(404);
    const bad = route("/Bad_Name", P1);
    expect(bad.kind === "error" && (await bad.response.json()).error).toBe("function_not_found");
  });

  async function setup(opts: { devPlayer?: string; jwksFetch?: typeof fetch } = {}) {
    const mock = await createMockAuth({ platformId: P1, log: () => {} });
    const invoked: { fn: string; headers: Headers; url: string; env: Record<string, string> }[] = [];
    const handler = createHandler({
      platformId: P1,
      secrets: { STEAM_KEY: "s" },
      jwks: new Jwks("http://host.docker.internal:4010/orbit/v1/jwks", opts.jwksFetch ?? mock.fetcher()),
      devPlayer: opts.devPlayer,
      functionExists: async (fn) => fn === "hello",
      invoke: async (fn, forwarded, _original, envVars) => {
        invoked.push({ fn, headers: forwarded.headers, url: forwarded.url, env: Object.fromEntries(envVars) });
        return new Response("ok");
      },
      requestId: () => "req_test",
    });
    const signIn = await mock.fetch(
      new Request(`${mock.origin}/orbit/v1/platforms/${P1}/players/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login: "player@example.com", password: "Password123!" }),
      }),
    );
    const { access_token: token } = (await signIn.json()) as { access_token: string };
    return { mock, handler, invoked, token };
  }

  it("answers health with the platform", async () => {
    const { handler } = await setup();
    expect(await (await handler(new Request("http://localhost:9000/_exwave/health"))).json()).toEqual({ platformId: P1 });
  });

  it("verifies a real mock token and sets the production headers", async () => {
    const { handler, invoked, token } = await setup();
    const res = await handler(
      new Request(`http://localhost:9000/${P1}/hello/sub?x=1`, { headers: { authorization: `Bearer ${token}`, "x-exwave-player": "forged" } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req_test");
    const call = invoked[0]!;
    expect(call.url).toBe("http://localhost:9000/sub?x=1");
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("x-exwave-platform-id")).toBe(P1);
    const player = JSON.parse(Buffer.from(call.headers.get("x-exwave-player")!, "base64url").toString());
    expect(player).toMatchObject({ method: "managed", platform_id: P1, anonymous: false });
    expect(player.id).toMatch(/^managed:/);
    expect(call.env).toMatchObject({ STEAM_KEY: "s", EXWAVE_PLATFORM_ID: P1, EXWAVE_FUNCTION_NAME: "hello" });
  });

  it("answers 401 to a bad token and treats no token as anonymous", async () => {
    const { handler, invoked, token } = await setup();
    const [h, p] = token.split(".");
    const forged = `${h}.${p}.${Buffer.alloc(64).toString("base64url")}`;
    for (const bad of [forged, "not-a-jwt", `${h}.${Buffer.from('{"sub":"x"}').toString("base64url")}.x`]) {
      const res = await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${bad}` } }));
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("invalid_token");
    }
    const anon = await handler(new Request("http://localhost:9000/hello"));
    expect(anon.status).toBe(200);
    expect(invoked.at(-1)!.headers.get("x-exwave-player")).toBeNull();
  });

  it("refuses a token of another platform", async () => {
    const other = await createMockAuth({ platformId: P2, log: () => {} });
    const res = await other.fetch(
      new Request(`${other.origin}/orbit/v1/platforms/${P2}/players/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login: "player1", password: "Password123!" }),
      }),
    );
    const { access_token } = (await res.json()) as { access_token: string };
    const { handler } = await setup({ jwksFetch: other.fetcher() });
    expect((await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${access_token}` } }))).status).toBe(401);
  });

  it("refetches the JWKS when the mock restarts with new keys under the same kid", async () => {
    const first = await createMockAuth({ platformId: P1, log: () => {} });
    const second = await createMockAuth({ platformId: P1, log: () => {} });
    let current = first;
    let fetches = 0;
    let clock = 1_000_000;
    const jwks = new Jwks("http://mock/orbit/v1/jwks", ((input: RequestInfo | URL, init?: RequestInit) => {
      fetches++;
      return current.fetcher()(input, init);
    }) as typeof fetch, () => clock);
    const tokenOf = async (m: typeof first) =>
      ((await (await m.fetch(new Request(`${m.origin}/orbit/v1/platforms/${P1}/players/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login: "player1", password: "Password123!" }),
      }))).json()) as { access_token: string }).access_token;
    expect((await jwks.verify(await tokenOf(first), P1)).ok).toBe(true);
    current = second;
    clock += 5_000;
    expect((await jwks.verify(await tokenOf(second), P1)).ok).toBe(true);
    expect(fetches).toBe(2);
  });

  it("accepts EOS, Steam and Meta player access tokens", async () => {
    const { publicKey, privateKey } = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", publicKey);
    const jwksFetch = (async () => Response.json({ keys: [{ ...jwk, kid: "eos-test" }] })) as typeof fetch;
    const sign = async (claims: Record<string, unknown>) => {
      const signed = `${b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "eos-test" }))}.${b64url(JSON.stringify(claims))}`;
      const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(signed)));
      return `${signed}.${sig.toString("base64url")}`;
    };
    const now = Math.floor(Date.now() / 1000);
    const puid = "0002a1b2c3d4e5f60718293a4b5c6d7e";
    const claims = (method: string) => ({
      iss: PAT_ISSUER,
      aud: PAT_AUDIENCE,
      token_use: "player_access",
      sub: `${method}:${P1}:${puid}`,
      project_id: P1,
      auth_method: method,
      iat: now,
      exp: now + 900,
    });
    const { handler, invoked } = await setup({ jwksFetch });
    const res = await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${await sign(claims("eos"))}` } }));
    expect(res.status).toBe(200);
    const player = JSON.parse(Buffer.from(invoked.at(-1)!.headers.get("x-exwave-player")!, "base64url").toString());
    expect(player).toMatchObject({ id: `eos:${puid}`, method: "eos", platform_id: P1, anonymous: false });
    for (const method of ["steam", "meta"]) {
      const answer = await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${await sign(claims(method))}` } }));
      expect(answer.status).toBe(200);
    }
    const unknown = await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${await sign(claims("epic"))}` } }));
    expect(unknown.status).toBe(401);
  });

  it("answers 503 when the JWKS cannot be read, and keeps --player as an explicit fake", async () => {
    const { handler, token } = await setup({ jwksFetch: refused, devPlayer: "dev:alice" });
    const res = await handler(new Request("http://localhost:9000/hello", { headers: { authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(503);
    expect(devPlayer("dev:alice", P1)).toBeTruthy();
    const { handler: h2, invoked } = await setup({ devPlayer: "dev:alice" });
    await h2(new Request("http://localhost:9000/hello"));
    expect(JSON.parse(Buffer.from(invoked[0]!.headers.get("x-exwave-player")!, "base64url").toString()).id).toBe("dev:alice");
  });
});

describe("exwave functions serve", () => {
  const studio: FakeOrg = {
    key: "exn_cli",
    org: { id: "org-1", slug: "exwave", name: "Exwave" },
    platforms: [{ id: P1, slug: "my-game", name: "My Game" }, { id: P2, slug: "two", name: "Two" }],
    envs: { "my-game": ["dev"] },
  };
  const DEV = envId("my-game", "dev");

  function fnProject(): string {
    const dir = project({ game: "my-game", text: '[run]\nDATABASE_URL = "database_url"\n' });
    mkdirSync(join(dir, "functions", "hello"), { recursive: true });
    writeFileSync(join(dir, "functions", "hello", "index.ts"), "export default () => new Response('hi');");
    return dir;
  }

  /** The network of a test: the fake Nexus, and the auth mock on its default port when it runs. */
  function setup(mockServes?: string) {
    const nexus = fakeNexus([studio]);
    const fetchImpl = (async (u: string, init?: RequestInit) =>
      String(u).startsWith("http://localhost:4010/") && mockServes ? Response.json({ platform_id: mockServes }) : nexus.fetch(u, init)) as typeof fetch;
    const dir = fnProject();
    return { dir, calls: nexus.calls, ctx: testContext({ login: loginFor([studio]), cwd: dir, fetch: fetchImpl }) };
  }

  it("runs for the chosen environment, with its database and the local auth mock", async () => {
    const { dir, ctx } = setup(DEV);
    const plan = await planServe(ctx, loadConfig(dir, {}));
    expect(plan).toMatchObject({ platformId: DEV, target: "my-game, environment dev", port: 9000, jwksUrl: "http://host.docker.internal:4010/orbit/v1/jwks", warnings: [] });
    const args = plan.runner.args.join(" ");
    expect(args).toContain("-p 127.0.0.1:9000:9000");
    expect(args).toContain(`EXWAVE_PLATFORM_ID=${DEV}`);
    expect(args).toContain('EXWAVE_DEV_SECRETS={"EXWAVE_DATABASE_URL":"postgresql://app@db/my-game--dev"}');
    if (process.platform === "linux") expect(args).toContain("--add-host host.docker.internal:host-gateway");
  });

  it("lets .env.local and flags win, and works without a login", async () => {
    const { dir, ctx, calls } = setup();
    writeFileSync(join(dir, ".env.local"), "EXWAVE_DATABASE_URL=postgresql://local/x\nEXWAVE_PLATFORM_ID=nope\nSTEAM=1\n");
    const flags = { port: 9300, platform: "two" };
    const plan = await planServe(ctx, loadConfig(dir, {}, flags), flags);
    expect(plan).toMatchObject({ platformId: P2, port: 9300, jwksUrl: "https://auth.test/orbit/v1/jwks" });
    expect(plan.secretNames.sort()).toEqual(["EXWAVE_DATABASE_URL", "STEAM"]);
    expect(calls.some((c) => c.url.includes("/services"))).toBe(false);

    const anonymous = testContext({ cwd: dir });
    expect(await planServe(anonymous, loadConfig(dir, { EXWAVE_PLATFORM: P1 }))).toMatchObject({ platformId: P1, port: 9000 });
    const none = await planServe(anonymous, loadConfig(dir, {}));
    expect(none.platformId).toBe("00000000-0000-0000-0000-000000000000");
    expect(anonymous.out.errors.join("\n")).toMatch(/Going on without the game/);
  });
});

describe("exwave auth serve", () => {
  const studio: FakeOrg = {
    key: "exn_cli",
    org: { id: "org-1", slug: "exwave", name: "Exwave" },
    platforms: [{ id: P1, slug: "my-game", name: "My Game" }, { id: P2, slug: "two", name: "Two" }],
    envs: { "my-game": ["dev"] },
  };
  const DEV = envId("my-game", "dev");
  const inProject = () => testContext({ login: loginFor([studio]), fetch: fakeNexus([studio]).fetch, cwd: project({ game: "my-game", text: '[run]\nVITE_KEY = "publishable_key"\n' }) });

  it("takes the chosen environment, or the flags, and works without a game", async () => {
    expect(await planAuthServe(inProject(), {})).toEqual({ platformId: DEV, port: 4010, target: "my-game, environment dev", variables: ["VITE_KEY"] });
    expect(await planAuthServe(inProject(), { env: "production" })).toMatchObject({ platformId: P1 });
    expect(await planAuthServe(inProject(), { platform: "two", port: 4999 })).toMatchObject({ platformId: P2, port: 4999 });
    expect(await planAuthServe(testContext(), {})).toMatchObject({ platformId: undefined, port: 4010 });
  });

  it("starts the mock for that platform and prints its publishable key", async () => {
    const ctx = inProject();
    const stop = new AbortController();
    let ready: { port: number; platformId: string; publishableKey: string } | undefined;
    const done = authServe(ctx, {
      port: 0,
      signal: stop.signal,
      onReady: (info) => {
        ready = info;
        stop.abort();
      },
    });
    expect(await done).toBe(0);
    expect(ready!.platformId).toBe(DEV);
    expect(ctx.out.lines.join("\n")).toContain(ready!.publishableKey);
    expect(ctx.out.errors.join("\n")).toContain("exwave run --local sets it as VITE_KEY");
  });
});
