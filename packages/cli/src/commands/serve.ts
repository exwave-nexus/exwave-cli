import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { DEFAULT_AUTH_MOCK_PORT, DEFAULT_FUNCTIONS_PORT } from "../constants.js";
import type { Context } from "../context.js";
import { edgeRuntimeCommand, type Runner, run } from "../edge-runtime.js";
import { CliError } from "../errors.js";
import { extractEmbedded, standalone } from "../standalone.js";
import { checkAuthMock } from "../local-check.js";
import type { Output } from "../output.js";
import { bindIfPossible } from "../remote.js";
import { databaseUrl } from "../run-values.js";
import { parseDotenv } from "../validate.js";
import { listLocalFunctions } from "./bundle.js";
import { targetName } from "./target.js";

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
  /** The game and environment, for the banner. */
  target: string;
  jwksUrl: string;
  /** Where the player tokens come from, for the banner. */
  auth: string;
  functions: string[];
  /** Names only: the values are secrets. */
  secretNames: string[];
  warnings: string[];
}

/**
 * Works out what `serve` runs: the chosen environment's ID; the JWKS from the local auth
 * mock when it runs for that environment, else from Exwave Auth; EXWAVE_DATABASE_URL from
 * the environment's database when `[run]` uses a database, unless .env.local sets it.
 */
export async function planServe(ctx: Context, config: Config, opts: ServeOptions = {}): Promise<ServePlan> {
  const fns = listLocalFunctions(config);
  if (fns.length === 0) throw new CliError("No functions in functions/. Create one with: exwave functions new <name>");
  const warnings: string[] = [];
  const bound = await bindIfPossible(ctx, config, opts);
  if (!bound) warnings.push(`No game: functions see EXWAVE_PLATFORM_ID=${NO_PLATFORM}. Run exwave init, or pass --game.`);
  const platformId = bound ? config.platform! : NO_PLATFORM;
  const port = opts.port ?? DEFAULT_FUNCTIONS_PORT;

  const mock = bound && !(await checkAuthMock(ctx.fetch, DEFAULT_AUTH_MOCK_PORT, platformId, config.envName));
  const authPort = mock ? DEFAULT_AUTH_MOCK_PORT : undefined;
  const jwksUrl = authPort ? `http://host.docker.internal:${authPort}/orbit/v1/jwks` : `${ctx.authOrigin}/orbit/v1/jwks`;
  const auth = authPort ? `the auth mock on port ${authPort}` : ctx.authOrigin;

  const envFile = opts.envFile ?? join(config.root, ".env.local");
  const secrets = existsSync(envFile) ? parseDotenv(readFileSync(envFile, "utf8")) : {};
  for (const k of Object.keys(secrets)) {
    if (k.startsWith("EXWAVE_") && k !== "EXWAVE_DATABASE_URL") delete secrets[k];
  }
  if (config.bound?.account && !secrets.EXWAVE_DATABASE_URL && Object.values(config.project?.run ?? {}).includes("database_url")) {
    secrets.EXWAVE_DATABASE_URL = await databaseUrl(ctx, config);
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
  return { runner, port, platformId, target: bound ? targetName(config) : platformId, jwksUrl, auth, functions: fns, secretNames: Object.keys(secrets), warnings };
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
  out.err(`Serving ${plan.functions.length} function(s) for ${plan.target} on the pinned edge-runtime:`);
  for (const f of plan.functions) out.err(`  http://localhost:${plan.port}/${plan.platformId}/${f}  (or /${f})`);
  out.err(`Player tokens are verified with ${plan.auth}. Calls without one are anonymous` + (player ? `, except that they run as ${player} (--player, never verified).` : "."));
  if (plan.secretNames.length > 0) out.err(`Function env: ${plan.secretNames.join(", ")}`);
}
