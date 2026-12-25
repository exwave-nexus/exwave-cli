// Routing and player-token checks of the local main worker (index.ts). Kept free of
// Deno and edge-runtime globals so the CLI's tests run it under Node as well.
// Token checks mirror exwave-functions' src/auth.rs.

export const PAT_ISSUER = "exwave-auth";
export const PAT_AUDIENCE = "exwave-player-services";
/** Sign-in methods a player access token's subject may name (`<method>:<platform>:<id>`). */
export const PLAYER_METHODS = ["trusted", "dev", "managed", "anonymous", "eos", "steam", "meta"];
export const NAME = /^[a-z][a-z0-9-]{0,62}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64urlBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function unb64url(s: string): string {
  return new TextDecoder().decode(unb64urlBytes(s));
}

export function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: code, message }, { status });
}

export type Route =
  | { kind: "health" }
  | { kind: "function"; fn: string; rest: string[] }
  | { kind: "error"; response: Response };

/**
 * `/<platform id>/<function>[/path]` as in production, or the shorter `/<function>[/path]`.
 * A UUID-shaped first segment is a platform: another platform's id answers 404.
 */
export function route(pathname: string, platformId: string): Route {
  const [, first, ...after] = pathname.split("/");
  if (first === "_exwave" && after[0] === "health" && after.length === 1) return { kind: "health" };
  let fn = first;
  let rest = after;
  if (first && UUID.test(first)) {
    if (first.toLowerCase() !== platformId.toLowerCase()) {
      return {
        kind: "error",
        response: errorResponse(404, "platform_not_found", `This server runs platform ${platformId}, not ${first}.`),
      };
    }
    [fn, ...rest] = after;
  }
  if (!fn || !NAME.test(fn)) {
    return {
      kind: "error",
      response: errorResponse(404, "function_not_found", `Call /${platformId}/<function>[/path] or /<function>[/path].`),
    };
  }
  return { kind: "function", fn, rest };
}

export type PatResult = { ok: true; player: Record<string, unknown> } | { ok: false; error: "invalid" | "unavailable" };

interface Jwk {
  kid?: string;
  kty?: string;
  crv?: string;
  x?: string;
}

/** Ed25519 keys from Exwave Auth's JWKS, or from the local auth mock's. */
export class Jwks {
  private keys = new Map<string, CryptoKey>();
  private fetchedAt = 0;

  constructor(
    readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
    /** The mock makes new keys (same kid) at each start, so refetch soon after a miss. */
    private readonly minRefetchMs = 1000,
  ) {}

  private async refresh(force: boolean): Promise<boolean> {
    const age = this.clock() - this.fetchedAt;
    if (this.fetchedAt && age < (force ? this.minRefetchMs : 300_000)) return this.keys.size > 0;
    try {
      const res = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return this.keys.size > 0;
      const body = (await res.json()) as { keys?: Jwk[] };
      const keys = new Map<string, CryptoKey>();
      for (const k of body.keys ?? []) {
        if (k.kty !== "OKP" || k.crv !== "Ed25519" || !k.x) continue;
        try {
          keys.set(
            k.kid ?? "",
            await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: k.x }, { name: "Ed25519" }, false, ["verify"]),
          );
        } catch {
          // Skip a key this runtime cannot import.
        }
      }
      if (keys.size === 0) return this.keys.size > 0;
      this.keys = keys;
      this.fetchedAt = this.clock();
      return true;
    } catch {
      return this.keys.size > 0; // keep serving with the last keys
    }
  }

  /** Verifies a player access token for `platformId`; refetches once on an unknown kid or a bad signature. */
  async verify(token: string, platformId: string, nowSeconds = Math.floor(this.clock() / 1000)): Promise<PatResult> {
    const kid = headerKid(token);
    if (kid === undefined) return { ok: false, error: "invalid" };
    if (!(await this.refresh(false))) return { ok: false, error: "unavailable" };
    let key = this.keys.get(kid);
    if (key) {
      const result = await verifyPat(token, key, platformId, nowSeconds);
      if (result.ok || result.reason !== "signature") return strip(result);
    }
    // Unknown kid, or a key that no longer matches (the mock restarted): refetch once.
    if (!(await this.refresh(true))) return { ok: false, error: "unavailable" };
    key = this.keys.get(kid);
    if (!key) return { ok: false, error: "invalid" };
    return strip(await verifyPat(token, key, platformId, nowSeconds));
  }
}

function strip(r: Awaited<ReturnType<typeof verifyPat>>): PatResult {
  return r.ok ? r : { ok: false, error: "invalid" };
}

function headerKid(token: string): string | undefined {
  try {
    const h = JSON.parse(unb64url(token.split(".")[0] ?? "")) as { alg?: unknown; kid?: unknown };
    if (h.alg !== "EdDSA") return undefined;
    return typeof h.kid === "string" ? h.kid : "";
  } catch {
    return undefined;
  }
}

/** Same checks as production: signature, iss, aud, token_use, exp, nbf, project and subject. */
export async function verifyPat(
  token: string,
  key: CryptoKey,
  platformId: string,
  now: number,
): Promise<{ ok: true; player: Record<string, unknown> } | { ok: false; reason: "format" | "signature" | "claims" }> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "format" };
  const [h, p, s] = parts as [string, string, string];
  let sig: Uint8Array;
  let claims: Record<string, unknown>;
  try {
    sig = unb64urlBytes(s);
    claims = JSON.parse(unb64url(p)) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "format" };
  }
  if (sig.length !== 64) return { ok: false, reason: "format" };
  const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, new TextEncoder().encode(`${h}.${p}`));
  if (!valid) return { ok: false, reason: "signature" };
  const str = (k: string) => (typeof claims[k] === "string" ? (claims[k] as string) : undefined);
  const aud = claims.aud;
  const audOk = aud === PAT_AUDIENCE || (Array.isArray(aud) && aud.includes(PAT_AUDIENCE));
  const exp = typeof claims.exp === "number" ? claims.exp : undefined;
  const nbfOk = typeof claims.nbf !== "number" || claims.nbf <= now + 30;
  const project = platformId.toLowerCase();
  if (
    str("iss") !== PAT_ISSUER ||
    !audOk ||
    str("token_use") !== "player_access" ||
    exp === undefined ||
    exp < now ||
    !nbfOk ||
    str("project_id")?.toLowerCase() !== project
  ) {
    return { ok: false, reason: "claims" };
  }
  const sub = str("sub") ?? "";
  const first = sub.indexOf(":");
  const second = sub.indexOf(":", first + 1);
  if (first < 0 || second < 0) return { ok: false, reason: "claims" };
  const method = sub.slice(0, first);
  const subProject = sub.slice(first + 1, second);
  const id = sub.slice(second + 1);
  if (subProject.toLowerCase() !== project || !PLAYER_METHODS.includes(method)) {
    return { ok: false, reason: "claims" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    return { ok: false, reason: "claims" };
  }
  return {
    ok: true,
    player: { id: `${method}:${decoded}`, method, platform_id: project, anonymous: method === "anonymous", claims },
  };
}

/** The `x-exwave-player` value for `--player <id>`: an explicit fake, never verified. */
export function devPlayer(id: string, platformId: string): string {
  return b64url(
    JSON.stringify({ id, method: id.split(":")[0] || "dev", platform_id: platformId, anonymous: false, claims: { sub: id } }),
  );
}

export function encodePlayer(player: Record<string, unknown>): string {
  return b64url(JSON.stringify(player));
}

export interface HandlerOptions {
  platformId: string;
  secrets: Record<string, string>;
  /** Unset: no player token can be checked, so a request with one answers 503. */
  jwks?: Jwks;
  devPlayer?: string;
  functionExists(fn: string): Promise<boolean>;
  /** Runs the function's worker with the forwarded request. */
  invoke(fn: string, forwarded: Request, original: Request, envVars: [string, string][]): Promise<Response>;
  requestId?: () => string;
}

/**
 * The local main worker's request handling, as in production: routes the platform-prefixed
 * and the short path, verifies the player token (none means an anonymous call, a bad one
 * answers 401), strips caller-sent x-exwave-* headers and Authorization, sets the platform,
 * function, deployment, request id and player headers.
 */
export function createHandler(opts: HandlerOptions): (req: Request) => Promise<Response> {
  const newRequestId = opts.requestId ?? (() => "req_" + crypto.randomUUID().replace(/-/g, "").slice(0, 26));
  return async (req) => {
    const url = new URL(req.url);
    const r = route(url.pathname, opts.platformId);
    if (r.kind === "health") return Response.json({ platformId: opts.platformId });
    if (r.kind === "error") return r.response;
    const { fn, rest } = r;
    if (!(await opts.functionExists(fn))) {
      return errorResponse(404, "function_not_found", `No function "${fn}": functions/${fn}/index.ts does not exist.`);
    }

    let player: string | null = null;
    const auth = req.headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token) {
      if (!opts.jwks) return errorResponse(503, "unavailable", "Player verification is unavailable");
      const result = await opts.jwks.verify(token, opts.platformId);
      if (!result.ok && result.error === "unavailable") {
        return errorResponse(503, "unavailable", `Player verification is unavailable: could not read ${opts.jwks.url}. Is the auth mock running?`);
      }
      if (!result.ok) return errorResponse(401, "invalid_token", "The player access token is invalid");
      player = encodePlayer(result.player);
    } else if (opts.devPlayer) {
      player = devPlayer(opts.devPlayer, opts.platformId);
    }

    const requestId = newRequestId();
    const headers = new Headers();
    for (const [k, v] of req.headers) {
      if (!k.startsWith("x-exwave-") && k !== "authorization") headers.set(k, v);
    }
    headers.set("x-exwave-platform-id", opts.platformId);
    headers.set("x-exwave-function", fn);
    headers.set("x-exwave-deployment", "dep_local");
    headers.set("x-exwave-request-id", requestId);
    if (player) headers.set("x-exwave-player", player);

    const target = new URL("/" + rest.join("/") + url.search, url.origin);
    const forwarded = new Request(target, {
      method: req.method,
      headers,
      body: req.body,
      // @ts-ignore: needed for streamed bodies.
      duplex: "half",
    });
    const envVars = Object.entries({
      ...opts.secrets,
      EXWAVE_PLATFORM_ID: opts.platformId,
      EXWAVE_FUNCTION_NAME: fn,
      EXWAVE_DEPLOYMENT_ID: "dep_local",
    });
    let res: Response;
    try {
      res = await opts.invoke(fn, forwarded, req, envVars);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/not found|No such file|ENOENT/i.test(msg)) {
        return errorResponse(404, "function_not_found", `No function "${fn}" in functions/.`);
      }
      // Production answers every limit (wall clock, CPU, memory) with this one code.
      if (/wall ?clock|memory|cpu|resource/i.test(msg)) {
        return errorResponse(546, "resource_limit", "The call hit a resource limit (3 s wall clock, CPU or 128 MiB memory).");
      }
      console.error(msg);
      return errorResponse(500, "worker_error", msg);
    }
    const out = new Response(res.body, res);
    out.headers.set("x-request-id", requestId);
    return out;
  };
}
