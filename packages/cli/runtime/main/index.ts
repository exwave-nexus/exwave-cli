// Local main worker for `exwave functions serve`. Mirrors what Exwave does in
// production (see runtime-contract.md) closely enough to develop against:
// - routes /<function>/<sub path> to functions/<function>/index.ts
// - strips caller-sent x-exwave-* headers, then sets the platform, function,
//   deployment and request id headers
// - turns `Authorization: Bearer <PAT>` into x-exwave-player WITHOUT verifying the
//   signature (production verifies it), or uses EXWAVE_DEV_PLAYER
// - does not forward Authorization to the function
// - applies the first release's limits: 3 s wall clock, 128 MiB memory.
// It is never deployed.

const FUNCTIONS_DIR = "/home/functions";
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const PLATFORM_ID = Deno.env.get("EXWAVE_PLATFORM_ID") ?? "00000000-0000-0000-0000-000000000000";
const SECRETS: Record<string, string> = JSON.parse(Deno.env.get("EXWAVE_DEV_SECRETS") ?? "{}");
const DEV_PLAYER = Deno.env.get("EXWAVE_DEV_PLAYER") ?? "";

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
}

function error(status: number, code: string, message: string): Response {
  return Response.json({ error: code, message }, { status });
}

function playerFrom(req: Request): string | null | Response {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    try {
      const claims = JSON.parse(unb64url(auth.slice(7).split(".")[1] ?? ""));
      if (typeof claims.sub !== "string") throw new Error("no sub");
      const platform = typeof claims.sub === "string" && claims.sub.startsWith("managed:")
        ? claims.sub.split(":")[1]
        : (claims.platform_id ?? PLATFORM_ID);
      return b64url(JSON.stringify({
        id: claims.sub,
        method: claims.auth_method ?? (claims.sub.split(":")[0] || "unknown"),
        platform_id: platform,
        anonymous: claims.auth_method === "dev" || claims.anonymous === true,
        claims,
      }));
    } catch {
      return error(401, "invalid_token", "The bearer token is not a JWT (exwave functions serve decodes it without verifying).");
    }
  }
  if (DEV_PLAYER) {
    return b64url(JSON.stringify({
      id: DEV_PLAYER,
      method: DEV_PLAYER.split(":")[0] || "dev",
      platform_id: PLATFORM_ID,
      anonymous: false,
      claims: { sub: DEV_PLAYER },
    }));
  }
  return null;
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const [, fn, ...rest] = url.pathname.split("/");
  if (!fn || !NAME.test(fn)) return error(404, "function_not_found", "Call /<function>[/path].");

  try {
    await Deno.stat(`${FUNCTIONS_DIR}/${fn}/index.ts`);
  } catch {
    return error(404, "function_not_found", `No function "${fn}": functions/${fn}/index.ts does not exist.`);
  }

  const player = playerFrom(req);
  if (player instanceof Response) return player;

  const requestId = "req_" + crypto.randomUUID().replace(/-/g, "").slice(0, 26);
  const headers = new Headers();
  for (const [k, v] of req.headers) {
    if (!k.startsWith("x-exwave-") && k !== "authorization") headers.set(k, v);
  }
  headers.set("x-exwave-platform-id", PLATFORM_ID);
  headers.set("x-exwave-function", fn);
  headers.set("x-exwave-deployment", "dep_local");
  headers.set("x-exwave-request-id", requestId);
  if (player) headers.set("x-exwave-player", player);

  const target = new URL("/" + rest.join("/") + url.search, url.origin);
  const forwarded = new Request(target, {
    method: req.method,
    headers,
    body: req.body,
    // @ts-ignore: Deno needs this for streamed bodies.
    duplex: "half",
  });
  // edge-runtime needs the original request's tag on any request it forwards.
  // @ts-ignore: EdgeRuntime is a global of the edge-runtime main worker.
  EdgeRuntime.applySupabaseTag(req, forwarded);

  const envVars = Object.entries({
    ...SECRETS,
    EXWAVE_PLATFORM_ID: PLATFORM_ID,
    EXWAVE_FUNCTION_NAME: fn,
    EXWAVE_DEPLOYMENT_ID: "dep_local",
  });

  try {
    // @ts-ignore: EdgeRuntime is a global of the edge-runtime main worker.
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: `${FUNCTIONS_DIR}/${fn}`,
      memoryLimitMb: 128,
      workerTimeoutMs: 3000,
      cpuTimeSoftLimitMs: 1000,
      cpuTimeHardLimitMs: 2000,
      noModuleCache: false,
      envVars,
      forceCreate: false,
      netAccessDisabled: false,
    });
    const res = await worker.fetch(forwarded);
    const out = new Response(res.body, res);
    out.headers.set("x-request-id", requestId);
    return out;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/not found|No such file|ENOENT/i.test(msg)) {
      return error(404, "function_not_found", `No function "${fn}" in functions/.`);
    }
    // Production answers every limit (wall clock, CPU, memory) with this one code.
    if (/wall ?clock|memory|cpu|resource/i.test(msg)) {
      return error(546, "resource_limit", "The call hit a resource limit (3 s wall clock, CPU or 128 MiB memory).");
    }
    console.error(msg);
    return error(500, "worker_error", msg);
  }
});
