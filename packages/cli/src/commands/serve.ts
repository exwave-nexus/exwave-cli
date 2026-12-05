import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { edgeRuntimeCommand, run } from "../edge-runtime.js";
import { CliError } from "../errors.js";
import type { Output } from "../output.js";
import { parseDotenv } from "../validate.js";
import { listLocalFunctions } from "./bundle.js";

export interface ServeOptions {
  port?: number;
  envFile?: string;
  player?: string;
}

/** The local main worker's folder. edge-runtime loads `index.ts` from the --main-service folder. */
export function runtimeDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "..", "runtime", "main"), join(here, "..", "runtime", "main")]) {
    if (existsSync(join(candidate, "index.ts"))) return candidate;
  }
  throw new CliError("Local runtime files not found in this installation.");
}

/**
 * `exwave functions serve`: runs every function in functions/ on the same pinned
 * edge-runtime Exwave uses, at http://localhost:<port>/<function>. Secrets come from
 * .env.local (or --env-file). Edits are picked up on the next request.
 */
export async function serve(config: Config, env: NodeJS.ProcessEnv, out: Output, opts: ServeOptions = {}): Promise<number> {
  const port = opts.port ?? 9000;
  const fns = listLocalFunctions(config);
  if (fns.length === 0) throw new CliError("No functions in functions/. Create one with: exwave functions new <name>");
  const envFile = opts.envFile ?? join(config.root, ".env.local");
  const secrets = existsSync(envFile) ? parseDotenv(readFileSync(envFile, "utf8")) : {};
  for (const k of Object.keys(secrets)) {
    if (k.startsWith("EXWAVE_") && k !== "EXWAVE_DATABASE_URL") delete secrets[k];
  }
  const runner = edgeRuntimeCommand(["start", "--main-service", "/home/main", "--port", "9000"], {
    env,
    mounts: [
      { host: runtimeDir(), container: "/home/main", readOnly: true },
      { host: config.functionsDir, container: "/home/functions", readOnly: true },
    ],
    ports: [`127.0.0.1:${port}:9000`],
    envVars: {
      EXWAVE_PLATFORM_ID: config.platform ?? "00000000-0000-0000-0000-000000000000",
      EXWAVE_DEV_SECRETS: JSON.stringify(secrets),
      ...(opts.player ? { EXWAVE_DEV_PLAYER: opts.player } : {}),
    },
  });
  if (env.EXWAVE_EDGE_RUNTIME_BIN) {
    throw new CliError("serve needs Docker: the local main worker expects the container's paths.");
  }
  out.err(`Serving ${fns.length} function(s) on the pinned edge-runtime:`);
  for (const f of fns) out.err(`  http://localhost:${port}/${f}`);
  out.err(
    "Player tokens are decoded but NOT verified locally" +
      (opts.player ? `; requests without one run as ${opts.player}.` : "; pass --player <id> to fake one."),
  );
  return run(runner);
}
