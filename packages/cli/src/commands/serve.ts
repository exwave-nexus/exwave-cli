import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { DEFAULT_AUTH_MOCK_PORT, DEFAULT_FUNCTIONS_PORT, UUID } from "../constants.js";
import type { Context } from "../context.js";
import { edgeRuntimeCommand, type Runner, run } from "../edge-runtime.js";
import { choose, resolveEnvironment } from "../environments.js";
import { CliError } from "../errors.js";
import { extractEmbedded, standalone } from "../standalone.js";
import { checkAuthMock } from "../local-check.js";
import type { Output } from "../output.js";
import { envPlatforms, findPlatform, optionalEnvironment } from "../remote.js";
import { parseDotenv } from "../validate.js";
import { listLocalFunctions } from "./bundle.js";

const NO_PLATFORM = "00000000-0000-0000-0000-000000000000";

export interface ServeOptions {
  port?: number;
  envFile?: string;
  player?: string;
  platform?: string;
  env?: string;
  org?: string;
}

/** The local main worker's folder. edge-runtime loads `index.ts` from the --main-service folder. */
export function runtimeDir(): string {
  const embedded = standalone();
  if (embedded) return join(extractEmbedded(embedded, "runtime"), "main");
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "..", "runtime", "main"), join(here, "..", "runtime", "main")]) {
    if (existsSync(join(candidate, "index.ts"))) return candidate;
  }
  throw new CliError("Local runtime files not found in this installation.");
}

export interface ServePlan {
  runner: Runner;
  port: number;
  platformId: string;
  jwksUrl: string;
  /** Where the player tokens come from, for the banner. */
  auth: string;
  functions: string[];
  /** Names only: the values are secrets. */
  secretNames: string[];
  warnings: string[];
}

/**
 * Works out what `serve` runs (section 8): the platform from `--platform`, else the env's
 * functions_url reference, else EXWAVE_PLATFORM and exwave.json; the port from `--port`,
 * else that reference; the JWKS from the env's auth reference (the local mock through
 * host.docker.internal, or Exwave Auth); EXWAVE_DATABASE_URL from the env's postgresql_url
 * reference unless .env.local sets it.
 */
export async function planServe(ctx: Context, config: Config, opts: ServeOptions = {}): Promise<ServePlan> {
  const fns = listLocalFunctions(config);
  if (fns.length === 0) throw new CliError("No functions in functions/. Create one with: exwave functions new <name>");
  const warnings: string[] = [];
  const env = await optionalEnvironment(ctx, opts);

  let platformId: string | undefined;
  if (opts.platform) {
    platformId = UUID.test(opts.platform) ? opts.platform : (await findPlatform(ctx, opts.platform)).platform.id;
  } else if (env && envPlatforms(env, "functions_url").length > 0) {
    platformId = (
      await choose(ctx, envPlatforms(env, "functions_url"), (p) => p.slug, `Env ${env.name} has functions on several platforms`, "Pass --platform <slug>.")
    ).id;
  } else if (config.platform) {
    platformId = UUID.test(config.platform) ? config.platform : (await findPlatform(ctx, config.platform)).platform.id;
  }
  if (!platformId) {
    warnings.push(`No platform: functions see EXWAVE_PLATFORM_ID=${NO_PLATFORM}. Use an env, or pass --platform.`);
    platformId = NO_PLATFORM;
  }
  platformId = platformId.toLowerCase();
  const refs = (env?.references ?? []).filter((r) => r.platform.id.toLowerCase() === platformId);

  const port = opts.port ?? refs.find((r) => r.kind === "functions_url" && r.target === "local")?.localPort ?? DEFAULT_FUNCTIONS_PORT;

  // Player tokens: the env's auth reference; without one, the local mock when it runs for this platform.
  const pk = refs.find((r) => r.kind === "publishable_key");
  let authPort: number | undefined;
  if (pk?.target === "local") {
    authPort = pk.localPort ?? DEFAULT_AUTH_MOCK_PORT;
    const w = await checkAuthMock(ctx.fetch, authPort, platformId, env!.name);
    if (w) warnings.push(w);
  } else if (!pk && platformId !== NO_PLATFORM) {
    const probe = await checkAuthMock(ctx.fetch, DEFAULT_AUTH_MOCK_PORT, platformId, "");
    if (!probe) authPort = DEFAULT_AUTH_MOCK_PORT;
  }
  const jwksUrl = authPort ? `http://host.docker.internal:${authPort}/orbit/v1/jwks` : `${ctx.authOrigin}/orbit/v1/jwks`;
  const auth = authPort ? `the auth mock on port ${authPort}` : ctx.authOrigin;

  const envFile = opts.envFile ?? join(config.root, ".env.local");
  const secrets = existsSync(envFile) ? parseDotenv(readFileSync(envFile, "utf8")) : {};
  for (const k of Object.keys(secrets)) {
    if (k.startsWith("EXWAVE_") && k !== "EXWAVE_DATABASE_URL") delete secrets[k];
  }
  if (env && !secrets.EXWAVE_DATABASE_URL && refs.some((r) => r.kind === "postgresql_url")) {
    const resolved = await resolveEnvironment(ctx, env, "functions serve");
    const pg = resolved.variables.filter((v) => v.kind === "postgresql_url" && v.platformId.toLowerCase() === platformId);
    const chosen = pg.find((v) => v.postgresqlRole === "app") ?? pg[0];
    if (chosen) secrets.EXWAVE_DATABASE_URL = chosen.value;
  }

  const runner = edgeRuntimeCommand(["start", "--main-service", "/home/main", "--port", "9000"], {
    env: ctx.env,
    mounts: [
      { host: runtimeDir(), container: "/home/main", readOnly: true },
      { host: config.functionsDir, container: "/home/functions", readOnly: true },
    ],
    ports: [`127.0.0.1:${port}:9000`],
    envVars: {
      EXWAVE_PLATFORM_ID: platformId,
      EXWAVE_JWKS_URL: jwksUrl,
      EXWAVE_DEV_SECRETS: JSON.stringify(secrets),
      ...(opts.player ? { EXWAVE_DEV_PLAYER: opts.player } : {}),
    },
    // --init: Ctrl-C stops the container (edge-runtime as PID 1 ignores SIGINT).
    // Docker Desktop resolves host.docker.internal by itself; Linux needs the host gateway.
    dockerArgs: ["--init", ...(process.platform === "linux" ? ["--add-host", "host.docker.internal:host-gateway"] : [])],
  });
  return { runner, port, platformId, jwksUrl, auth, functions: fns, secretNames: Object.keys(secrets), warnings };
}

/**
 * `exwave functions serve`: runs every function in functions/ on the same pinned
 * edge-runtime Exwave uses, at http://localhost:<port>/<platform>/<function> and
 * http://localhost:<port>/<function>. Secrets come from .env.local (or --env-file).
 * Edits are picked up on the next request.
 */
export async function serve(ctx: Context, config: Config, opts: ServeOptions = {}): Promise<number> {
  if (ctx.env.EXWAVE_EDGE_RUNTIME_BIN) {
    throw new CliError("serve needs Docker: the local main worker expects the container's paths.");
  }
  const plan = await planServe(ctx, config, opts);
  printBanner(ctx.out, plan, opts.player);
  return run(plan.runner);
}

function printBanner(out: Output, plan: ServePlan, player: string | undefined): void {
  for (const w of plan.warnings) out.err(`Warning: ${w}`);
  out.err(`Serving ${plan.functions.length} function(s) for platform ${plan.platformId} on the pinned edge-runtime:`);
  for (const f of plan.functions) out.err(`  http://localhost:${plan.port}/${plan.platformId}/${f}  (or /${f})`);
  out.err(`Player tokens are verified with ${plan.auth}. Calls without one are anonymous` + (player ? `, except that they run as ${player} (--player, never verified).` : "."));
  if (plan.secretNames.length > 0) out.err(`Function env: ${plan.secretNames.join(", ")}`);
}
