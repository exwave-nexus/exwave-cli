import { parseArgs } from "node:util";
import { login, logout, whoami } from "./commands/account.js";
import { authServe } from "./commands/auth-serve.js";
import { deploy } from "./commands/deploy.js";
import { envList, envShow, envWrite, runWithEnv, use } from "./commands/env.js";
import { logs } from "./commands/logs.js";
import { deployments, list, remove, rollback, secretsList, secretsSet, secretsUnset } from "./commands/manage.js";
import { newFunction } from "./commands/new.js";
import { serve } from "./commands/serve.js";
import { loadConfig } from "./config.js";
import { cliVersion, type Context, systemContext } from "./context.js";
import { CliError } from "./errors.js";
import { consoleOutput, type Output } from "./output.js";
import { bindRemote } from "./remote.js";

export const HELP = `exwave: the Exwave command line

Usage: exwave <command> [options]

Account:
  login [--no-browser]          Approve this machine in Nexus (once); keys go to the OS keychain
  logout                        Revoke this machine's keys and forget them
  whoami                        Your user and organizations, or the API key in EXWAVE_API_KEY

Environments (values from Nexus, never copied by hand):
  env list                      Your envs: usable or not, defaults, and the one this project uses
  env show [name]               An env's references (no values)
  use [name] [--clear]          Pick this project's env (saved in .exwave/env.json, ignored by git)
  run [--env <name>] -- <cmd>   Run a command with the env's variables
  env write [--env <name>] [--file .env] [--yes]
                                Merge the env's variables into a dotenv file
  auth serve [--port 4010] [--platform <slug|uuid>]
                                Run the local auth mock for the env's platform

Functions: exwave functions <command>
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
  --env <name>                  The env to use (else EXWAVE_ENV, .exwave/env.json, your default, the org default)
  --org <slug>                  The organization, when several have a match
  --platform <slug|uuid>        Overrides EXWAVE_PLATFORM, exwave.json and the env
  -h, --help, -v, --version

Environment:
  EXWAVE_API_KEY                Organization API key (exn_…), for CI; takes precedence over exwave login
  EXWAVE_ENV                    Env name
  EXWAVE_PLATFORM               Platform slug or UUID
  EXWAVE_LOGS_API_KEY           Separate key for logs, if you keep them apart
  EXWAVE_NEXUS_URL, EXWAVE_FUNCTIONS_API_URL, EXWAVE_LOGS_URL   Override the endpoints
  EXWAVE_EDGE_RUNTIME_BIN       Use a local edge-runtime binary instead of Docker to bundle
  EXWAVE_CREDENTIALS_STORE=file Keep login keys in ~/.config/exwave/credentials.json (0600), not the keychain
`;

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      platform: { type: "string" },
      env: { type: "string" },
      org: { type: "string" },
      port: { type: "string" },
      "env-file": { type: "string" },
      file: { type: "string" },
      player: { type: "string" },
      clear: { type: "boolean" },
      "no-browser": { type: "boolean" },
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
}

function port(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new CliError(`Invalid --port "${value}".`);
  return n;
}

export async function main(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: Output = consoleOutput,
  overrides: Partial<Context> = {},
): Promise<number> {
  // `exwave run [options] -- <command…>`: everything after `--` belongs to the command.
  const dash = argv.indexOf("--");
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const passthrough = dash >= 0 ? argv.slice(dash + 1) : [];
  let parsed;
  try {
    parsed = parse(own);
  } catch (e) {
    out.err(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values: v, positionals: p } = parsed;
  if (v.version) {
    out.out(cliVersion());
    return 0;
  }
  if (v.help || p.length === 0) {
    out.out(HELP);
    return 0;
  }
  const ctx: Context = { ...systemContext(cwd, env, out), ...overrides };
  const envFlags = { env: v.env, org: v.org };
  const [group, command, ...args] = p;
  try {
    switch (group) {
      case "login":
        await login(ctx, { browser: !v["no-browser"] });
        return 0;
      case "logout":
        await logout(ctx);
        return 0;
      case "whoami":
        await whoami(ctx);
        return 0;
      case "use":
        await use(ctx, command, { ...envFlags, clear: v.clear });
        return 0;
      case "run":
        return await runWithEnv(ctx, dash >= 0 ? passthrough : p.slice(1), envFlags);
      case "env":
        switch (command) {
          case "list":
          case "ls":
          case undefined:
            await envList(ctx, envFlags);
            return 0;
          case "show":
            await envShow(ctx, args[0], envFlags);
            return 0;
          case "write":
            await envWrite(ctx, { ...envFlags, file: v.file, yes: v.yes });
            return 0;
          default:
            out.err(`Unknown command "env ${command}".\n\n${HELP}`);
            return 2;
        }
      case "auth":
        if (command !== "serve") {
          out.err(`Unknown command "auth ${command ?? ""}".\n\n${HELP}`);
          return 2;
        }
        return await authServe(ctx, { ...envFlags, port: port(v.port), platform: v.platform });
      case "functions":
      case "fn":
        return await functions(ctx, command, args, v, envFlags);
      default:
        out.err(`Unknown command "${group}".\n\n${HELP}`);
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

async function functions(
  ctx: Context,
  command: string | undefined,
  args: string[],
  v: ReturnType<typeof parse>["values"],
  envFlags: { env?: string; org?: string },
): Promise<number> {
  const { out, env } = ctx;
  const config = loadConfig(ctx.cwd, env, { platform: v.platform });
  const need = (what: string) => {
    const a = args[0];
    if (!a) throw new CliError(`Missing ${what}. See: exwave --help`);
    return a;
  };
  /** The platform and key for commands that call Exwave (section 3.4). */
  const remote = () => bindRemote(ctx, config, { platform: v.platform, ...envFlags });
  switch (command) {
    case "new":
      newFunction(config, need("function name"), out, { platform: v.platform });
      return 0;
    case "serve":
      return await serve(ctx, config, {
        port: port(v.port),
        envFile: v["env-file"],
        player: v.player,
        platform: v.platform,
        ...envFlags,
      });
    case "deploy":
      await remote();
      await deploy(config, args, env, out, { activate: !v["no-activate"], sourceVersion: v["source-version"] });
      return 0;
    case "list":
    case "ls":
      await remote();
      await list(config, out);
      return 0;
    case "deployments":
      await remote();
      await deployments(config, need("function name"), out);
      return 0;
    case "rollback":
      await remote();
      await rollback(config, need("function name"), args[1], out);
      return 0;
    case "delete":
      await remote();
      await remove(config, need("function name"), Boolean(v.yes), out);
      return 0;
    case "secrets": {
      const [sub, ...rest] = args;
      await remote();
      if (sub === "list" || sub === "ls" || sub === undefined) await secretsList(config, out);
      else if (sub === "set") await secretsSet(config, rest, v["env-file"], out);
      else if (sub === "unset" || sub === "rm") await secretsUnset(config, rest, out);
      else throw new CliError(`Unknown secrets command "${sub}".`);
      return 0;
    }
    case "logs":
      await remote();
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
}
