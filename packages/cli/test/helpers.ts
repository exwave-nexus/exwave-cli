import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Prompt } from "../src/context.js";
import { memoryCredentialStore, type StoredLogin } from "../src/credentials.js";
import type { EnvironmentSummary, PlatformSummary } from "../src/nexus.js";
import type { Output } from "../src/output.js";

export const P1 = "11111111-1111-4111-8111-111111111111";
export const P2 = "22222222-2222-4222-8222-222222222222";
export const NEXUS = "https://nexus.test";
/** The developer API (api.exwave.net in production). */
export const API = "https://api.test";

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

/** A project folder with an exwave.toml: `game` and `functions.folder` ("functions") set from the arguments. */
export function project(extra: { game?: string; folder?: string; text?: string } = {}): string {
  const dir = tempDir("exwave-project-");
  writeFileSync(join(dir, "exwave.toml"), projectToml(extra));
  return dir;
}

export function projectToml(extra: { game?: string; folder?: string; text?: string } = {}): string {
  return `${extra.game ? `game = ${JSON.stringify(extra.game)}\n` : ""}${extra.text ?? ""}\n[functions]\nfolder = ${JSON.stringify(extra.folder ?? "functions")}\n`;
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

/** An env as `/v1/environments` sends it (snake_case, owner `organization`). */
export function envToApi(e: EnvironmentSummary): Record<string, unknown> {
  return {
    id: e.id,
    name: e.name,
    owner: e.owner === "org" ? "organization" : "user",
    description: e.description ?? null,
    is_org_default: e.isOrgDefault,
    is_user_default: e.isUserDefault,
    usable: e.usable,
    ...(e.unusableReason !== undefined ? { unusable_reason: e.unusableReason } : {}),
    references: e.references.map((r) => ({
      variable_name: r.variableName,
      kind: r.kind,
      platform: r.platform,
      target: r.target,
      local_port: r.localPort ?? null,
      postgresql_role: r.postgresqlRole ?? null,
    })),
  };
}

export const apiError = (status: number, code: string, message = code) =>
  Response.json({ error: { code, message, request_id: "req_test" } }, { status });

/**
 * A fake of Nexus's part of the developer API (`/v1/me`, `/v1/platforms`,
 * `/v1/environments`, `/v1/cli/login`), routed by bearer key. Unknown keys answer 401.
 * `extra` answers any other route first (return undefined to fall through).
 */
export function fakeNexus(orgs: FakeOrg[], extra?: (c: Call, o: FakeOrg) => Response | undefined | Promise<Response | undefined>) {
  return fakeFetch(async (c) => {
    const url = new URL(c.url);
    if (url.origin !== API) throw new TypeError("fetch failed: connection refused");
    const key = c.headers.authorization?.replace(/^Bearer /, "");
    const o = orgs.find((x) => x.key === key);
    if (!o) return apiError(401, "unauthorized", "Invalid key");
    const answered = await extra?.(c, o);
    if (answered) return answered;
    const route = `${c.method} ${url.pathname}`;
    switch (route) {
      case "GET /v1/me":
        return Response.json({ kind: "user", user: { id: "u1", email: "dev@example.com" }, organization: o.org, role: o.role ?? "owner", permissions: {} });
      case "GET /v1/platforms":
        return Response.json({ data: o.platforms ?? [], next_cursor: null });
      case "GET /v1/environments":
        return Response.json({ data: (o.envs ?? []).map(envToApi), next_cursor: null });
      case "DELETE /v1/cli/login":
        return new Response(null, { status: 204 });
      case "POST /v1/environments/resolve": {
        const body = c.body as { name?: string };
        const candidates = (o.envs ?? []).filter((e) => e.name === body.name);
        const e = candidates.find((x) => x.owner === "user") ?? candidates[0];
        if (!e) return apiError(404, "environment_not_found", "No such env");
        return Response.json({
          environment: { id: e.id, name: e.name, owner: e.owner === "org" ? "organization" : "user" },
          selected_by: "name",
          variables: e.references.map((r) => ({
            name: r.variableName,
            value: o.values?.[r.variableName] ?? `${e.name}:${r.variableName}`,
            kind: r.kind,
            platform_id: r.platform.id,
            target: r.target,
            local_port: r.localPort ?? null,
            postgresql_role: r.postgresqlRole ?? null,
          })),
        });
      }
      default:
        return apiError(404, "not_found", `No route ${route}`);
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

export function scriptedPrompt(
  choices: number[] = [],
  confirms: boolean[] = [],
  texts: string[] = [],
  picks: number[][] = [],
): Prompt & { asked: string[] } {
  const asked: string[] = [];
  const names = (items: (string | { label: string })[]) => items.map((i) => (typeof i === "string" ? i : i.label)).join(" | ");
  return {
    asked,
    async select(question, items) {
      asked.push(`${question} ${names(items)}`);
      return choices.shift() ?? 0;
    },
    async confirm(question) {
      asked.push(question);
      return confirms.shift() ?? false;
    },
    async text(question, opts) {
      asked.push(question);
      const value = texts.shift() ?? opts?.suggestion ?? opts?.initial ?? "";
      const error = opts?.validate?.(value);
      if (error) throw new Error(`scripted answer "${value}" to "${question}" is invalid: ${error}`);
      return value;
    },
    async multiselect(question, items, initiallySelected = []) {
      asked.push(`${question} ${names(items)}`);
      return picks.shift() ?? initiallySelected;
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
    apiUrl: API,
    nexusUrl: NEXUS,
    nexusAuthUrl: "https://auth.test/nexus/auth",
    authOrigin: "https://auth.test",
    ...rest,
    opened,
  } as Context & { out: ReturnType<typeof capture>; opened: string[] };
}
