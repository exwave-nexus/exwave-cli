import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Prompt } from "../src/context.js";
import { memoryCredentialStore, type StoredLogin } from "../src/credentials.js";
import type { EnvironmentSummary, PlatformSummary, ResolvedEnvironment } from "../src/nexus.js";
import type { Output } from "../src/output.js";

export const P1 = "11111111-1111-4111-8111-111111111111";
export const P2 = "22222222-2222-4222-8222-222222222222";
export const NEXUS = "https://nexus.test";

export function capture(): Output & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), color: false };
}

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

export function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetch: f, calls };
}

export function tempDir(prefix = "exwave-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function project(extra: Record<string, unknown> = {}): string {
  const dir = tempDir("exwave-project-");
  writeFileSync(join(dir, "exwave.json"), JSON.stringify({ functionsDir: "functions", ...extra }));
  return dir;
}

/** One organization as the fake Nexus sees it. */
export interface FakeOrg {
  key: string;
  org: { id: string; slug: string; name: string };
  role?: string;
  envs?: EnvironmentSummary[];
  platforms?: PlatformSummary[];
  /** Values by variable name, for resolve. */
  values?: Record<string, string>;
}

export function env(name: string, over: Partial<EnvironmentSummary> = {}): EnvironmentSummary {
  return {
    id: `env-${name}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    owner: "org",
    isOrgDefault: false,
    isUserDefault: false,
    usable: true,
    references: [],
    ...over,
  };
}

/** A fake Nexus CLI API, routed by bearer key. Unknown keys answer 401. */
export function fakeNexus(orgs: FakeOrg[]) {
  return fakeFetch((c) => {
    const url = new URL(c.url);
    if (url.origin !== NEXUS) throw new TypeError("fetch failed: connection refused");
    const key = c.headers.authorization?.replace(/^Bearer /, "");
    const o = orgs.find((x) => x.key === key);
    if (!o) return Response.json({ error: "unauthorized", message: "Invalid key" }, { status: 401 });
    const route = `${c.method} ${url.pathname.replace("/api/cli/v1", "")}`;
    switch (route) {
      case "GET /me":
        return Response.json({ kind: "user", user: { id: "u1", email: "dev@example.com" }, organization: o.org, role: o.role ?? "owner" });
      case "GET /platforms":
        return Response.json({ platforms: o.platforms ?? [] });
      case "GET /environments":
        return Response.json({ environments: o.envs ?? [] });
      case "DELETE /login":
        return new Response(null, { status: 204 });
      case "POST /environments/resolve": {
        const body = c.body as { name?: string };
        const candidates = (o.envs ?? []).filter((e) => e.name === body.name);
        const e = candidates.find((x) => x.owner === "user") ?? candidates[0];
        if (!e) return Response.json({ error: "environment_not_found", message: "No such env" }, { status: 404 });
        const res: ResolvedEnvironment = {
          environment: { id: e.id, name: e.name, owner: e.owner },
          variables: e.references.map((r) => ({
            name: r.variableName,
            value: o.values?.[r.variableName] ?? `${e.name}:${r.variableName}`,
            kind: r.kind,
            platformId: r.platform.id,
            target: r.target,
            localPort: r.localPort,
            postgresqlRole: r.postgresqlRole,
          })),
        };
        return Response.json(res);
      }
      default:
        return Response.json({ error: "not_found" }, { status: 404 });
    }
  });
}

export function loginFor(orgs: FakeOrg[]): StoredLogin {
  return {
    user: { id: "u1", email: "dev@example.com" },
    organizations: orgs.map((o) => ({
      ...o.org,
      role: o.role ?? "owner",
      keyId: `kid-${o.org.slug}`,
      key: o.key,
      expiresAt: "2999-01-01T00:00:00Z",
    })),
  };
}

export function scriptedPrompt(choices: number[] = [], confirms: boolean[] = []): Prompt & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async select(question, items) {
      asked.push(`${question} ${items.join(" | ")}`);
      return choices.shift() ?? 0;
    },
    async confirm(question) {
      asked.push(question);
      return confirms.shift() ?? false;
    },
  };
}

export function testContext(over: Partial<Context> & { login?: StoredLogin | null } = {}): Context & { out: ReturnType<typeof capture>; opened: string[] } {
  const opened: string[] = [];
  const { login, ...rest } = over;
  return {
    cwd: tempDir(),
    env: {},
    out: capture(),
    fetch: (() => Promise.reject(new Error("no network in tests"))) as typeof fetch,
    store: memoryCredentialStore(login ?? null),
    prompt: undefined,
    openUrl: (u) => opened.push(u),
    sleep: async () => {},
    hostname: "test-host",
    cliVersion: "0.2.0",
    nexusUrl: NEXUS,
    nexusAuthUrl: "https://auth.test/nexus/auth",
    authOrigin: "https://auth.test",
    ...rest,
    opened,
  } as Context & { out: ReturnType<typeof capture>; opened: string[] };
}
