import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { login, logout, whoami } from "../src/commands/account.js";
import { fileCredentialStore, keychainCredentialStore, memoryCredentialStore } from "../src/credentials.js";
import { pollDeviceToken } from "../src/device.js";
import { API, fakeFetch, NEXUS, tempDir, testContext } from "./helpers.js";

const AUTH = "https://auth.test/nexus/auth";

function deviceServer(tokenAnswers: { status: number; body: unknown }[]) {
  return fakeFetch((c) => {
    if (c.url === `${AUTH}/device/code`) {
      return Response.json({
        device_code: "dev-code",
        user_code: "ABCD-EFGH",
        verification_uri: "https://elsewhere/device",
        expires_in: 600,
        interval: 5,
      });
    }
    if (c.url === `${AUTH}/device/token`) {
      const a = tokenAnswers.shift()!;
      return Response.json(a.body, { status: a.status });
    }
    if (c.url === `${API}/v1/cli/login` && c.method === "POST") {
      return Response.json({
        user: { id: "u1", email: "dev@example.com", name: "Dev" },
        organizations: [
          { id: "org-1", slug: "exwave", name: "Exwave", role: "owner", key_id: "k1", key: "exn_one", expires_at: "2999-03-07T09:00:00Z" },
          { id: "org-2", slug: "other", name: "Other", role: "member", key_id: "k2", key: "exn_two", expires_at: "2999-03-07T09:00:00Z" },
        ],
      });
    }
    if (c.url === `${API}/v1/cli/login` && c.method === "DELETE") {
      return c.headers.authorization === "Bearer exn_two"
        ? Response.json({ error: { code: "unauthorized", message: "Revoked", request_id: "r" } }, { status: 401 })
        : new Response(null, { status: 204 });
    }
    if (c.url === `${API}/v1/me`) {
      const org = c.headers.authorization === "Bearer exn_one" ? { id: "org-1", slug: "exwave", name: "Exwave" } : { id: "org-2", slug: "other", name: "Other" };
      return Response.json({ kind: "user", user: { id: "u1", email: "dev@example.com" }, organization: org, role: org.slug === "exwave" ? "owner" : "member" });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  });
}

describe("exwave login", () => {
  it("runs the device flow, exchanges the token for one key per org, and stores them", async () => {
    const server = deviceServer([
      { status: 400, body: { error: "authorization_pending" } },
      { status: 400, body: { error: "slow_down" } },
      { status: 200, body: { access_token: "session-token", token_type: "Bearer", expires_in: 600 } },
    ]);
    const store = memoryCredentialStore();
    const sleeps: number[] = [];
    const ctx = testContext({ fetch: server.fetch, store, sleep: async (ms) => void sleeps.push(ms) });
    await login(ctx);
    expect(ctx.opened).toEqual([`${NEXUS}/device?user_code=ABCD-EFGH&hostname=test-host&cli_version=0.2.0`]);
    expect(sleeps).toEqual([5000, 5000, 10000]);
    const token = server.calls.filter((c) => c.url.endsWith("/device/token"))[0]!;
    expect(token.body).toEqual({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dev-code", client_id: "exwave-cli" });
    expect(server.calls.find((c) => c.url.endsWith("/device/code"))!.body).toEqual({ client_id: "exwave-cli" });
    const exchange = server.calls.find((c) => c.url.endsWith("/v1/cli/login"))!;
    expect(exchange.headers.authorization).toBe("Bearer session-token");
    expect(exchange.body).toEqual({ hostname: "test-host", cli_version: "0.2.0" });
    expect(store.value!.organizations.map((o) => o.key)).toEqual(["exn_one", "exn_two"]);
    expect(ctx.out.lines.join("\n")).toMatch(/exwave\s+owner\s+2999-03-07/);
  });

  it("only prints the URL with --no-browser, and reports a denial", async () => {
    const server = deviceServer([{ status: 400, body: { error: "access_denied" } }]);
    const ctx = testContext({ fetch: server.fetch });
    const code = await main(["login", "--no-browser"], ctx.cwd, {}, ctx.out, ctx);
    expect(code).toBe(1);
    expect(ctx.opened).toEqual([]);
    expect(ctx.out.errors.join("\n")).toContain(`${NEXUS}/device?user_code=ABCD-EFGH&hostname=test-host&cli_version=0.2.0`);
    expect(ctx.out.errors.at(-1)).toMatch(/denied/);
  });

  it("prints exactly the URL it opens, with every value URL-encoded", async () => {
    const urlOf = async (browser: boolean) => {
      const server = deviceServer([{ status: 400, body: { error: "access_denied" } }]);
      const ctx = testContext({ fetch: server.fetch, hostname: "Luc's Mac+Book &co", cliVersion: "0.2.0-beta+1" });
      await main(browser ? ["login"] : ["login", "--no-browser"], ctx.cwd, {}, ctx.out, ctx);
      const printed = /at: (\S+)$/.exec(ctx.out.errors.find((l) => l.startsWith("Approve this machine"))!)![1]!;
      return { printed, opened: ctx.opened };
    };
    const browser = await urlOf(true);
    const noBrowser = await urlOf(false);
    expect(browser.opened).toEqual([browser.printed]);
    expect(noBrowser.opened).toEqual([]);
    expect(noBrowser.printed).toBe(browser.printed);
    const url = new URL(noBrowser.printed);
    expect(url.origin + url.pathname).toBe(`${NEXUS}/device`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ user_code: "ABCD-EFGH", hostname: "Luc's Mac+Book &co", cli_version: "0.2.0-beta+1" });
    expect(noBrowser.printed).not.toMatch(/[ &]co|\+Book|'/);
  });

  it("stops when the code expires", async () => {
    let now = 0;
    const { fetch } = fakeFetch(() => Response.json({ error: "authorization_pending" }, { status: 400 }));
    await expect(
      pollDeviceToken(fetch, AUTH, { device_code: "d", user_code: "u", expires_in: 12, interval: 5 }, async (ms) => void (now += ms), () => now),
    ).rejects.toThrow(/expired/);
  });
});

describe("exwave whoami and logout", () => {
  async function loggedIn() {
    const server = deviceServer([{ status: 200, body: { access_token: "t" } }]);
    const store = memoryCredentialStore();
    const ctx = testContext({ fetch: server.fetch, store });
    await login(ctx);
    return { ctx, server, store };
  }

  it("shows the user and organizations with roles", async () => {
    const { ctx } = await loggedIn();
    ctx.out.lines.length = 0;
    await whoami(ctx);
    expect(ctx.out.lines[0]).toMatch(/^dev@example.com/);
    expect(ctx.out.lines.join("\n")).toMatch(/other\s+Other\s+member/);
  });

  it("deletes every key through Nexus, then locally (an already revoked key is fine)", async () => {
    const { ctx, server, store } = await loggedIn();
    await logout(ctx);
    const deletes = server.calls.filter((c) => c.method === "DELETE").map((c) => c.headers.authorization).sort();
    expect(deletes).toEqual(["Bearer exn_one", "Bearer exn_two"]);
    expect(store.value).toBeNull();
    expect(ctx.out.errors.filter((e) => e.startsWith("Warning"))).toEqual([]);
  });

  it("tells the user to log in again when a key expired", async () => {
    const ctx = testContext({
      login: {
        user: { id: "u1", email: "dev@example.com" },
        organizations: [{ id: "o", slug: "exwave", name: "E", role: "owner", keyId: "k", key: "exn_old", expiresAt: "2000-01-01T00:00:00Z" }],
      },
    });
    await whoami(ctx);
    expect(ctx.out.errors[0]).toMatch(/expired\. Run: exwave login/);
  });
});

describe("credential stores", () => {
  const sample = {
    user: { id: "u", email: "e@x" },
    organizations: [{ id: "o1", slug: "a", name: "A", role: "owner", keyId: "k", key: "exn_secret", expiresAt: "2999-01-01T00:00:00Z" }],
  };

  it("falls back to a 0600 file keyed by Nexus URL", async () => {
    const path = join(tempDir(), "exwave", "credentials.json");
    const store = fileCredentialStore(path, NEXUS);
    await store.save(sample);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await fileCredentialStore(path, "https://other.test").load()).toBeNull();
    expect(await store.load()).toEqual(sample);
    await store.clear();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
  });

  it("keeps one keychain entry per organization's key and none for organizations left", async () => {
    const entries = new Map<string, string>();
    class Entry {
      constructor(private readonly service: string, private readonly account: string) {}
      private get id() {
        return `${this.service}|${this.account}`;
      }
      setPassword(p: string) {
        entries.set(this.id, p);
      }
      getPassword() {
        return entries.get(this.id) ?? null;
      }
      deletePassword() {
        return entries.delete(this.id);
      }
    }
    const store = keychainCredentialStore(NEXUS, Entry);
    await store.save({ ...sample, organizations: [...sample.organizations, { ...sample.organizations[0]!, id: "o2", key: "exn_two" }] });
    expect(entries.get("exwave-cli|nexus.test/org/o1")).toBe("exn_secret");
    expect(entries.get("exwave-cli|nexus.test/login")).not.toContain("exn_");
    await store.save(sample);
    expect(entries.has("exwave-cli|nexus.test/org/o2")).toBe(false);
    expect(await store.load()).toEqual(sample);
    await store.clear();
    expect(entries.size).toBe(0);
  });
});
