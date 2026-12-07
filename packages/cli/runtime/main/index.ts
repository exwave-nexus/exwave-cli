// Local main worker for `exwave functions serve`. Mirrors what Exwave does in
// production (see runtime-contract.md) closely enough to develop against:
// - routes /<platform id>/<function>/<sub path> and /<function>/<sub path> to
//   functions/<function>/index.ts; GET /_exwave/health answers { platformId }
// - verifies `Authorization: Bearer <PAT>` with the JWKS of the env's auth (the local
//   mock or Exwave Auth) and turns it into x-exwave-player; no token is an anonymous
//   call, a bad one answers 401; EXWAVE_DEV_PLAYER fakes a player for calls without one
// - strips caller-sent x-exwave-* headers and Authorization, then sets the platform,
//   function, deployment and request id headers
// - applies the first release's limits: 3 s wall clock, 128 MiB memory.
// The logic lives in lib.ts. It is never deployed.

import { createHandler, Jwks } from "./lib.ts";

const FUNCTIONS_DIR = "/home/functions";
const PLATFORM_ID = Deno.env.get("EXWAVE_PLATFORM_ID") ?? "00000000-0000-0000-0000-000000000000";
const JWKS_URL = Deno.env.get("EXWAVE_JWKS_URL") ?? "";

const handler = createHandler({
  platformId: PLATFORM_ID,
  secrets: JSON.parse(Deno.env.get("EXWAVE_DEV_SECRETS") ?? "{}"),
  jwks: JWKS_URL ? new Jwks(JWKS_URL) : undefined,
  devPlayer: Deno.env.get("EXWAVE_DEV_PLAYER") || undefined,
  async functionExists(fn) {
    try {
      await Deno.stat(`${FUNCTIONS_DIR}/${fn}/index.ts`);
      return true;
    } catch {
      return false;
    }
  },
  async invoke(fn, forwarded, original, envVars) {
    // edge-runtime needs the original request's tag on any request it forwards.
    // @ts-ignore: EdgeRuntime is a global of the edge-runtime main worker.
    EdgeRuntime.applySupabaseTag(original, forwarded);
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
    return await worker.fetch(forwarded);
  },
});

Deno.serve(handler);
