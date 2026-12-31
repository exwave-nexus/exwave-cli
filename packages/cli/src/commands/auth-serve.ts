import { networkInterfaces } from "node:os";
import { loadConfig } from "../config.js";
import { DEFAULT_AUTH_MOCK_PORT } from "../constants.js";
import type { Context } from "../context.js";
import { CliError } from "../errors.js";
import { bindIfPossible } from "../remote.js";
import { targetName } from "./target.js";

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

/** The mock's platform, which is the chosen environment's ID, and its port. Works without a game or login too. */
export async function planAuthServe(ctx: Context, opts: Pick<AuthServeOptions, "port" | "platform" | "env" | "org">): Promise<{ platformId: string | undefined; port: number; target: string | undefined; variables: string[] }> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: opts.platform, envName: opts.env });
  const bound = await bindIfPossible(ctx, config, opts);
  return {
    platformId: bound ? config.platform : undefined,
    port: opts.port ?? DEFAULT_AUTH_MOCK_PORT,
    target: bound ? targetName(config) : undefined,
    variables: Object.entries(config.project?.run ?? {}).flatMap(([name, value]) => (value === "publishable_key" ? [name] : [])),
  };
}

/** `exwave auth serve [--port] [--platform]`: the auth mock for the chosen environment. */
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
  ctx.out.err(`  Exwave auth mock  ${mock.origin}${plan.target ? `   (${plan.target})` : ""}`);
  ctx.out.err(`  Platform          ${mock.platformId}${plan.platformId ? "" : " (the mock's default; pass --game, or run exwave init)"}`);
  ctx.out.out(`  Publishable key   ${mock.publishableKey}`);
  if (plan.variables.length > 0) ctx.out.err(`    exwave run --local sets it as ${plan.variables.join(", ")}`);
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
