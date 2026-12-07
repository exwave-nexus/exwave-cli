import { networkInterfaces } from "node:os";
import { DEFAULT_AUTH_MOCK_PORT, UUID } from "../constants.js";
import type { Context } from "../context.js";
import { choose, type ListedEnvironment } from "../environments.js";
import { CliError } from "../errors.js";
import { findPlatform, optionalEnvironment } from "../remote.js";

export interface AuthServeOptions {
  port?: number;
  platform?: string;
  env?: string;
  org?: string;
  /** Tests stop the server with this instead of Ctrl-C. */
  signal?: AbortSignal;
  /** Called once the mock listens (tests). */
  onReady?: (info: { port: number; platformId: string; publishableKey: string }) => void;
}

/**
 * The Docker bridge address on Linux, so `exwave functions serve` reaches the mock
 * from its container through host.docker.internal (host-gateway). Docker Desktop
 * (macOS, Windows) forwards to the host's loopback by itself.
 */
export function dockerBridgeAddress(): string | undefined {
  if (process.platform !== "linux") return undefined;
  return networkInterfaces().docker0?.find((a) => a.family === "IPv4")?.address;
}

/** Platform and port for the mock: flags first, then the env's local publishable_key references. */
export async function planAuthServe(
  ctx: Context,
  opts: Pick<AuthServeOptions, "port" | "platform" | "env" | "org">,
): Promise<{ platformId: string | undefined; port: number; env: ListedEnvironment | undefined; variables: string[] }> {
  const env = await optionalEnvironment(ctx, opts);
  const local = (env?.references ?? []).filter((r) => r.kind === "publishable_key" && r.target === "local");
  let platformId: string | undefined;
  if (opts.platform) {
    platformId = UUID.test(opts.platform) ? opts.platform.toLowerCase() : (await findPlatform(ctx, opts.platform)).platform.id;
  } else if (local.length > 0) {
    const platforms = [...new Map(local.map((r) => [r.platform.id, r.platform])).values()];
    platformId = (await choose(ctx, platforms, (p) => p.slug, `Env ${env!.name} uses the auth mock for several platforms`, "Pass --platform <slug>.")).id;
  }
  const refs = local.filter((r) => r.platform.id === platformId);
  const port = opts.port ?? refs.find((r) => r.localPort)?.localPort ?? DEFAULT_AUTH_MOCK_PORT;
  return { platformId, port, env, variables: refs.map((r) => r.variableName) };
}

/** `exwave auth serve [--port] [--platform]`: the auth mock for the selected env's platform. */
export async function authServe(ctx: Context, opts: AuthServeOptions = {}): Promise<number> {
  const plan = await planAuthServe(ctx, opts);
  const { startMockServer, SEED_USERS } = await import("@exwave-nexus/auth-mock");
  const bridge = dockerBridgeAddress();
  let server: Awaited<ReturnType<typeof startMockServer>>;
  try {
    server = await startMockServer({
      port: plan.port,
      platformId: plan.platformId,
      ...(bridge ? { hostnames: ["127.0.0.1", "::1", bridge] } : {}),
      log: (line) => ctx.out.err(line),
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new CliError(`Port ${plan.port} is in use. Is an auth mock already running? Stop it, or pass --port.`);
    }
    throw e;
  }
  const { mock } = server;
  const seed = SEED_USERS[0];
  ctx.out.err("");
  ctx.out.err(`  Exwave auth mock  ${mock.origin}${plan.env ? `   (env ${plan.env.name})` : ""}`);
  ctx.out.err(`  Platform          ${mock.platformId}${plan.platformId ? "" : " (the mock's default; pass --platform or use an env)"}`);
  ctx.out.out(`  Publishable key   ${mock.publishableKey}`);
  if (plan.variables.length > 0) ctx.out.err(`    exwave run sets it as ${plan.variables.join(", ")}`);
  ctx.out.err(`  Test users (password ${seed?.password}): ${SEED_USERS.map((u) => u.email).join(", ")}`);
  ctx.out.err(`  Email links are printed here instead of being sent. Ctrl-C to stop.`);
  ctx.out.err("");
  opts.onReady?.({ port: server.port, platformId: mock.platformId, publishableKey: mock.publishableKey });

  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      opts.signal?.removeEventListener("abort", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener("abort", stop);
  });
  await server.close();
  return 0;
}
