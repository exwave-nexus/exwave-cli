import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Prompt } from "../src/context.js";
import { memoryCredentialStore, type StoredLogin } from "../src/credentials.js";
import type { PlatformSummary } from "../src/nexus.js";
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
  platforms?: PlatformSummary[];
  /** Names of the environments besides production, by the game's slug. `deleting:` in front of one that is going. */
  envs?: Record<string, string[]>;
  /** The key can't read the environments. */
  envsForbidden?: boolean;
  /** Environments and games without a database. */
  noDatabase?: boolean;
}

/** The ID the fake gives an environment. */
export const envId = (game: string, name: string): string => {
  const hex = Buffer.from(`${game}--${name}`).toString("hex").padEnd(12, "0").slice(-12);
  return `eeeeeeee-0000-4000-8000-${hex}`;
};

/** A game's environments as the API lists them, production first. */
export function environmentsOf(game: PlatformSummary, names: string[] = []): Record<string, unknown>[] {
  return [
    { name: "production", platform_id: game.id, slug: game.slug, is_production: true, state: "active", created_at: "2026-12-01T10:00:00.000Z" },
    ...names.map((n) => {
      const name = n.replace("deleting:", "");
      return { name, platform_id: envId(game.slug, name), slug: `${game.slug}--${name}`, is_production: false, state: name === n ? "active" : "deleting", created_at: "2026-12-30T10:00:00.000Z" };
    }),
  ];
}

/** Answers for a game that has production only, for tests about something else. */
export function onlyProduction(c: Call, id = P1): Response | undefined {
  const url = new URL(c.url);
  if (!url.pathname.endsWith("/environments")) return undefined;
  return Response.json({ data: environmentsOf({ id, slug: "my-game", name: "My Game" }), next_cursor: null });
}

export const apiError = (status: number, code: string, message = code) =>
  Response.json({ error: { code, message, request_id: "req_test" } }, { status });

/**
 * A fake of Nexus's part of the developer API (`/v1/me`, `/v1/platforms` with
 * environments and connection values, `/v1/cli/login`), routed by bearer key. Unknown keys answer 401.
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
    const [, , , ref, part, name] = url.pathname.split("/").map(decodeURIComponent);
    const games = o.platforms ?? [];
    const listed = (g: PlatformSummary) => environmentsOf(g, o.envs?.[g.slug]);
    const game = games.find((g) => g.id === ref || g.slug === ref);
    if (part === "environments") {
      if (o.envsForbidden) return apiError(403, "forbidden", "Needs platform: read");
      if (!game) return apiError(404, "platform_not_found", `No platform ${ref}`);
      if (c.method === "GET") return Response.json({ data: listed(game), next_cursor: null });
      if (c.method === "POST") {
        const created = (c.body as { name: string }).name;
        (o.envs ??= {})[game.slug] = [...(o.envs[game.slug] ?? []), created];
        return Response.json({ environment: listed(game).at(-1) }, { status: 201 });
      }
      const environment = listed(game).find((e) => e.name === name);
      return Response.json({ environment: { ...environment, state: "deleted" } });
    }
    const target = games.flatMap(listed).find((e) => e.platform_id === ref || e.slug === ref);
    if (part === "connection") {
      if (!target) return apiError(404, "platform_not_found", `No platform ${ref}`);
      return Response.json({ connection: { publishable_key: `pk:${String(target.slug)}`, functions_url: `https://fn.test/${String(target.platform_id)}` } });
    }
    if (target && part === "services") {
      return Response.json({ services: { auth: { state: "ready" }, postgresql: { state: o.noDatabase ? "missing" : "ready", database_id: o.noDatabase ? null : "db-1" }, asset_storage: { state: "missing" } } });
    }
    if (target && url.pathname.endsWith("/databases/db-1/connection")) {
      return Response.json({ connection: { url: `postgresql://${(c.body as { role: string }).role}@db/${String(target.slug)}` } });
    }
    switch (route) {
      case "GET /v1/me":
        return Response.json({ kind: "user", user: { id: "u1", email: "dev@example.com" }, organization: o.org, role: o.role ?? "owner", permissions: {} });
      case "GET /v1/platforms":
        return Response.json({ data: o.platforms ?? [], next_cursor: null });
      case "DELETE /v1/cli/login":
        return new Response(null, { status: 204 });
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
