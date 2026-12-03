import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { deploy } from "./commands/deploy.js";
import { logs } from "./commands/logs.js";
import { deployments, list, remove, rollback, secretsList, secretsSet, secretsUnset } from "./commands/manage.js";
import { newFunction } from "./commands/new.js";
import { serve } from "./commands/serve.js";
import { loadConfig } from "./config.js";
import { CliError } from "./errors.js";
import { consoleOutput, type Output } from "./output.js";

export const HELP = `exwave: the Exwave command line

Usage: exwave functions <command> [options]

Commands:
  new <name>                    Create functions/<name>/index.ts (and the project, if needed)
  serve [--port 9000]           Run every function locally on the same runtime as Exwave
        [--env-file .env.local] [--player <player id>]
  deploy [name…]                Bundle and deploy (all functions when no name is given)
        [--no-activate] [--source-version <text>]
  list                          List deployed functions
  deployments <name>            List a function's versions
  rollback <name> [version|id]  Make an earlier version live (the previous one by default)
  delete <name> --yes           Delete a function and all its versions
  secrets list                  List secret names
  secrets set KEY=VALUE… [--env-file <file>]
  secrets unset KEY…
  logs <name> [--follow] [--since 1h] [--level error] [--contains text] [--request-id req_…] [--limit 100]

Global options:
  --platform <uuid>             Overrides exwave.json and EXWAVE_PLATFORM
  -h, --help, -v, --version

Environment:
  EXWAVE_API_KEY                Organization API key (exn_…) with functions: write, logs: read
  EXWAVE_PLATFORM               Platform UUID
  EXWAVE_LOGS_API_KEY           Separate key for logs, if you keep them apart
  EXWAVE_FUNCTIONS_API_URL, EXWAVE_LOGS_URL   Override the API endpoints
  EXWAVE_EDGE_RUNTIME_BIN       Use a local edge-runtime binary instead of Docker to bundle
`;

function version(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version: string }).version;
}

export async function main(argv: string[], cwd: string, env: NodeJS.ProcessEnv, out: Output = consoleOutput): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        platform: { type: "string" },
        port: { type: "string" },
        "env-file": { type: "string" },
        player: { type: "string" },
        "no-activate": { type: "boolean" },
        "source-version": { type: "string" },
        yes: { type: "boolean", short: "y" },
        follow: { type: "boolean", short: "f" },
        since: { type: "string" },
        level: { type: "string", multiple: true },
        contains: { type: "string" },
        "request-id": { type: "string" },
        limit: { type: "string" },
      },
    });
  } catch (e) {
    out.err(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values: v, positionals: p } = parsed;
  if (v.version) {
    out.out(version());
    return 0;
  }
  if (v.help || p.length === 0) {
    out.out(HELP);
    return 0;
  }
  const [group, command, ...args] = p;
  if (group !== "functions" && group !== "fn") {
    out.err(`Unknown command "${group}".\n\n${HELP}`);
    return 2;
  }
  const config = loadConfig(cwd, env, { platform: v.platform });
  const need = (what: string) => {
    const a = args[0];
    if (!a) throw new CliError(`Missing ${what}. See: exwave --help`);
    return a;
  };
  try {
    switch (command) {
      case "new":
        newFunction(config, need("function name"), out, { platform: v.platform });
        return 0;
      case "serve":
        return await serve(config, env, out, {
          port: v.port ? Number(v.port) : undefined,
          envFile: v["env-file"],
          player: v.player,
        });
      case "deploy":
        await deploy(config, args, env, out, { activate: !v["no-activate"], sourceVersion: v["source-version"] });
        return 0;
      case "list":
      case "ls":
        await list(config, out);
        return 0;
      case "deployments":
        await deployments(config, need("function name"), out);
        return 0;
      case "rollback":
        await rollback(config, need("function name"), args[1], out);
        return 0;
      case "delete":
        await remove(config, need("function name"), Boolean(v.yes), out);
        return 0;
      case "secrets": {
        const [sub, ...rest] = args;
        if (sub === "list" || sub === "ls" || sub === undefined) await secretsList(config, out);
        else if (sub === "set") await secretsSet(config, rest, v["env-file"], out);
        else if (sub === "unset" || sub === "rm") await secretsUnset(config, rest, out);
        else throw new CliError(`Unknown secrets command "${sub}".`);
        return 0;
      }
      case "logs":
        await logs(config, need("function name"), out, {
          follow: v.follow,
          since: v.since,
          limit: v.limit ? Number(v.limit) : undefined,
          level: v.level,
          contains: v.contains,
          requestId: v["request-id"],
        });
        return 0;
      default:
        out.err(`Unknown command "functions ${command ?? ""}".\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof CliError) {
      out.err(`Error: ${e.message}`);
      return e.exitCode;
    }
    throw e;
  }
}
