import { parseArgs } from "node:util";
import { login, logout, whoami } from "./commands/account.js";
import { authServe } from "./commands/auth-serve.js";
import { eosProvider } from "./commands/eos-provider.js";
import { eosToken } from "./commands/eos-token.js";
import { areaHelp, areasSummary, findCommand, isArea, isGroup, NOT_YET, runApi, runCommand } from "./commands/api.js";
import { HAND_SUBCOMMANDS } from "./commands-table.js";
import { deploy } from "./commands/deploy.js";
import { envList, envShow, envWrite, runWithEnv, use } from "./commands/env.js";
import { logs } from "./commands/logs.js";
import { mcpCommand } from "./mcp/index.js";
import { deployments, list, remove, rollback, secretsList, secretsSet, secretsUnset } from "./commands/manage.js";
import { newFunction } from "./commands/new.js";
import { postgresConnect, postgresMongodb } from "./commands/postgres.js";
import { serve } from "./commands/serve.js";
import { loadConfig } from "./config.js";
import { cliVersion, type Context, systemContext } from "./context.js";
import { CliError, EXIT, UsageError } from "./errors.js";
import { consoleOutput, type Output } from "./output.js";
import { bindRemote } from "./remote.js";

export const HELP = `exwave: the Exwave command line

Usage: exwave <command> [options]

Account and project:
  login [--no-browser]          Approve this machine in Nexus (once); keys go to the OS keychain
  logout                        Revoke this machine's keys and forget them
  whoami                        Your user and organizations, or the API key in EXWAVE_API_KEY
  use [name] [--clear]          Pick this project's env (saved in .exwave/env.json, ignored by git)
  run [--env <name>] -- <cmd>   Run a command with the env's variables

Commands, by service (exwave <service> --help for each):
${areasSummary()}

  api list | api <operationId> | api <METHOD> </v1/path>
                                Any operation of the developer API

Not in the API yet, so only in Nexus:
${NOT_YET}

Global options:
  --env <name>                  The env to use (else EXWAVE_ENV, .exwave/env.json, your default, the org default)
  --org <slug>                  The organization, when several have a match
  --platform <slug|uuid>        Overrides EXWAVE_PLATFORM, exwave.json and the env
  --json                        Print JSON instead of text (errors too, on stderr)
  -h, --help, -v, --version

Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in (401), 4 permission denied (403),
5 not found (404), 6 conflict (409, 412), 7 invalid request (400, 422), 8 rate limited (429),
9 Exwave unavailable (5xx, network).

Environment:
  EXWAVE_API_KEY                Organization API key (exn_…), for CI; takes precedence over exwave login
  EXWAVE_ENV                    Env name
  EXWAVE_PLATFORM               Platform slug or UUID
  EXWAVE_LOGS_API_KEY           Separate key for logs, if you keep them apart
  EXWAVE_API_URL                The developer API (default https://api.exwave.net)
  EXWAVE_NEXUS_URL              Nexus, for the device approval page (default https://nexus.exwave.net)
  EXWAVE_EDGE_RUNTIME_BIN       Use a local edge-runtime binary instead of Docker to bundle
  EXWAVE_CREDENTIALS_STORE=file Keep login keys in ~/.config/exwave/credentials.json (0600), not the keychain
`;

/** Hand-written subcommands of an area: they go to the parser below, not the API table. */
function handWritten(area: string, sub: string | undefined): boolean {
  return (HAND_SUBCOMMANDS[area] ?? []).includes(sub);
}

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
      json: { type: "boolean" },
    },
  });
}

function port(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new UsageError(`Invalid --port "${value}".`);
  return n;
}

/** Prints an error: text, or with --json one JSON object on stderr. Returns the exit code. */
function fail(out: Output, e: CliError, json: boolean): number {
  if (json) {
    const api = e.apiError;
    out.err(
      JSON.stringify({
        error: {
          code: api?.code ?? (e.exitCode === EXIT.usage ? "usage" : "cli_error"),
          message: e.message,
          status: api?.status,
          request_id: api?.request_id,
          details: api?.details,
          exit_code: e.exitCode,
        },
      }),
    );
  } else {
    out.err(`Error: ${e.message}`);
  }
  return e.exitCode;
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
  const json = own.includes("--json");
  const output: Output = json ? { ...out, json: true, color: false } : out;
  const ctx: Context = { ...systemContext(cwd, env, output), ...overrides, out: output };

  // Service commands (exwave <service> [<group>…] <command> …, exwave api …) parse their own flags.
  const [first] = argv;
  const area = first === "fn" ? "functions" : first;
  const isHelp = (a: string) => a === "--help" || a === "-h";
  try {
    if (first === "api") return await runApi(ctx, argv.slice(1));
    if (first === "mcp") return await mcpCommand(ctx, argv.slice(1));
    if (first === "help") {
      const words = argv.slice(1).map((w) => (w === "fn" ? "functions" : w));
      output.out(isGroup(words) ? areaHelp(words) : HELP);
      return EXIT.ok;
    }
    if (area && isArea(area)) {
      const words = [area, ...argv.slice(1)];
      // Hand-written: Exwave Auth's player endpoint (not a developer API operation), and the
      // EOS settings, whose set merges flags into the current setting.
      if (area === "auth" && words[1] === "tokens" && words[2] === "eos") return await eosToken(ctx, words.slice(3));
      if (area === "auth" && words[1] === "providers" && words[2] === "eos") return await eosProvider(ctx, words.slice(3));
      // Hand-written: psql or mongosh in this terminal, and MongoDB compatible with its restart prompt.
      if (area === "postgres" && words[1] === "connect") return await postgresConnect(ctx, words.slice(2));
      if (area === "postgres" && words[1] === "mongodb") return await postgresMongodb(ctx, words.slice(2));
      const positional = words.filter((w) => !w.startsWith("-"));
      const second = positional[1];
      const helpAsked = words.some(isHelp);
      // The deepest group named, for help: `auth players --help` → auth players.
      let group = [area];
      while (positional.length > group.length && isGroup([...group, positional[group.length]!])) {
        group = [...group, positional[group.length]!];
      }
      const found = findCommand(words);
      if (found && found.entry.words.length >= group.length) return await runCommand(ctx, found.entry, found.rest);
      const groupOnly = positional.length === group.length;
      if (handWritten(area, second) && !(groupOnly && group.length > 1)) {
        // falls through to the hand-written commands below
      } else if (groupOnly && (helpAsked || words.length === group.length)) {
        output.out(areaHelp(group));
        return EXIT.ok;
      } else if (!handWritten(area, second)) {
        throw new UsageError(`Unknown command "exwave ${positional.slice(0, group.length + 1).join(" ")}". See: exwave ${group.join(" ")} --help`);
      }
    }
  } catch (e) {
    if (e instanceof CliError) return fail(output, e, json);
    throw e;
  }

  let parsed;
  try {
    parsed = parse(own);
  } catch (e) {
    return fail(output, new UsageError(`${(e as Error).message}${json ? "" : `\n\n${HELP}`}`), json);
  }
  const { values: v, positionals: p } = parsed;
  if (v.version) {
    output.out(json ? JSON.stringify({ version: cliVersion() }) : cliVersion());
    return EXIT.ok;
  }
  if (v.help || p.length === 0) {
    output.out(HELP);
    return EXIT.ok;
  }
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
            throw new UsageError(`Unknown command "env ${command}".\n\n${areaHelp("env")}`);
        }
      case "auth":
        if (command !== "serve") throw new UsageError(`Unknown command "auth ${command ?? ""}".\n\n${areaHelp("auth")}`);
        return await authServe(ctx, { ...envFlags, port: port(v.port), platform: v.platform });
      case "functions":
      case "fn":
        return await functions(ctx, command, args, v, envFlags);
      default:
        throw new UsageError(`Unknown command "${group}".\n\n${HELP}`);
    }
  } catch (e) {
    if (e instanceof CliError) return fail(output, e, json);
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
    if (!a) throw new UsageError(`Missing ${what}. See: exwave functions --help`);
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
      if (args[0] === "list") args.shift();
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
      if (sub === "list" || sub === "ls") await secretsList(config, out);
      else if (sub === "set") await secretsSet(config, rest, v["env-file"], out);
      else if (sub === "unset" || sub === "rm") await secretsUnset(config, rest, out);
      else throw new UsageError(`Unknown secrets command "${sub}".`);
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
      throw new UsageError(`Unknown command "functions ${command ?? ""}".\n\n${areaHelp("functions")}`);
  }
}
