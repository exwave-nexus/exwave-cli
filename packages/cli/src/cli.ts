import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { login, logout, whoami } from "./commands/account.js";
import { authServe } from "./commands/auth-serve.js";
import { areaHelp, isArea, isGroup, NOT_YET, runApi } from "./commands/api.js";
import { runArea } from "./commands/api-area.js";
import { HAND_SUBCOMMANDS } from "./commands-table.js";
import { assets, ASSETS_HELP } from "./commands/assets.js";
import { assertBranchDeploys, sayPaused } from "./ci/followed.js";
import { annotation, onGitHub } from "./github.js";
import { CI_HELP, ci } from "./commands/ci.js";
import { deploy } from "./commands/deploy.js";
import { envCreate, envDelete, envList, envWrite, runWithEnv, use } from "./commands/env.js";
import { logs } from "./commands/logs.js";
import { mcpCommand, offerMcpSetup } from "./mcp/index.js";
import { deployments, list, redeploy, remove, rollback } from "./commands/manage.js";
import { newFunction } from "./commands/new.js";
import { serve } from "./commands/serve.js";
import { server, SERVER_HELP } from "./commands/server.js";
import { type AfterInit, init } from "./commands/init.js";
import { status } from "./commands/status.js";
import { sayTarget } from "./commands/target.js";
import { settings, SETTINGS_HELP } from "./commands/settings.js";
import { DB_HELP, db, deployTask, gameLogs } from "./commands/tasks.js";

import { loadConfig } from "./config.js";
import { cliVersion, type Context, systemContext } from "./context.js";
import { CliError, EXIT, UsageError } from "./errors.js";
import { consoleOutput, type Output } from "./output.js";
import { ui } from "./ui/print.js";
import { bindRemote } from "./remote.js";

/** At the end of exwave init: offer to connect the AI agents on this machine (default no). */
const afterInit: AfterInit = async (ctx) => {
  await offerMcpSetup(ctx);
};

export const HELP = `exwave: the Exwave command line

Usage: exwave <command> [options]

Start here:
  login [--no-browser]          Approve this machine in Nexus (once); keys go to the OS keychain
  init [--game <slug>] [--engine unity|unreal|godot|other] [--create] [--force]
                                Link this folder to a game: writes exwave.toml
  status                        What the game uses, and the state of each part
  deploy [settings] [functions] [assets] [server]
                                Deploy what exwave.toml declares (asks before settings, files or servers change)
  settings pull                 Write the settings that the game has now to exwave.toml
  ci setup | status | resume | remove
                                Deploy on every push to GitHub: each environment follows a branch
  logs [--since 1h] [--level error] [--player <id>] [--server <name>] [--fleet <name>]
                                Follow the game's logs (--since or --no-follow: past lines)
  assets add | tag | push | pull | ls
                                Big files in versions, next to your Git commits
  server init | build | deploy  Your game server: a Dockerfile, its image, and its fleet
  db open | url | connect       The game's database: tables in Nexus, connection URL, psql
  db migrations | objects       Its migrations, and its JSON objects (list, export, import)
  mcp setup | status | remove | url
                                Connect your AI agents (Claude, Cursor…) to Exwave

Account and project:
  logout                        Revoke this machine's keys and forget them
  whoami                        Your user and organizations, or the API key in EXWAVE_API_KEY
  use [name] [--clear]          Choose this folder's environment (saved in .exwave/env.json, ignored by git)
  env list | create | delete    The game's environments, such as dev
  run [--env <name>] -- <cmd>   Run your app with the values of an environment
  env write                     Write those values to a dotenv file

Game backend:
  functions <command>           Exwave Functions: new, serve, deploy, redeploy, list, logs… (exwave functions --help)
  auth serve                    Run sign-in on this computer, with test players

Everything else, one command per API operation:
  api <service> <command>       e.g. exwave api platforms list (exwave api --help for the services)
  api list | api <operationId> | api <METHOD> </v1/path>

Not in the API yet, so only in Nexus:
${NOT_YET}

Global options:
  --env <name>                  The game's environment (else EXWAVE_ENV, then exwave use). With none chosen: the
                                game's only other environment, or a question; a build machine stops instead
  --org <slug>                  The organization, when several have a match
  --game <slug>                 The game: overrides EXWAVE_GAME and exwave.toml
  --json                        Print JSON instead of text (errors too, on stderr); never asks
  --no-input                    Never ask: fail with the flag to pass instead (also when CI is set)
  -h, --help, -v, --version

Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in (401), 4 permission denied (403),
5 not found (404), 6 conflict (409, 412), 7 invalid request (400, 422), 8 rate limited (429),
9 Exwave unavailable (5xx, network).

Environment:
  EXWAVE_API_KEY                Organization API key (exn_…), for CI; takes precedence over exwave login
  EXWAVE_ENV                    Environment, such as dev
  EXWAVE_GAME                   Game slug or UUID
  EXWAVE_LOGS_API_KEY           Separate key for logs, if you keep them apart
  EXWAVE_API_URL                The developer API (default https://api.exwave.net)
  EXWAVE_NEXUS_URL              Nexus, for the device approval page (default https://nexus.exwave.net)
  EXWAVE_EDGE_RUNTIME_BIN       Use a local edge-runtime binary instead of Docker to bundle
  EXWAVE_CREDENTIALS_STORE=file Keep login keys in ~/.config/exwave/credentials.json (0600), not the keychain
`;

/** Top-level groups whose API commands moved under exwave api: their other words are checked there. */
const GROUPS_WITH_API = new Set(["functions", "env", "auth", "assets"]);

/** Help for the hand-written top-level commands and groups. */
const TOP_HELP: Record<string, string> = {
  functions: `exwave functions: Exwave Functions

  functions new <name>                                           Create functions/<name>/index.ts (and the project, if needed)
  functions serve [--port 9000] [--env-file .env.local] [--player <id>]  Run every function locally on the same runtime as Exwave
  functions deploy [name…] [--folder <path>] [--no-activate] [--source-version <text>]
                                                                 Bundle and deploy (all functions when no name is given); functions
                                                                 that did not change are not sent again
  functions redeploy <name…>                                     Give them the latest variables of their sheets, on the same code
  functions list                                                 List deployed functions
  functions deployments <name>                                   List a function's versions
  functions rollback <name> [version|id]                         Make an earlier version live (the previous one by default)
  functions delete <name> --yes                                  Delete a function and all its versions
  functions logs <name> [--follow] [--since 1h] [--level error]  Read or follow a function's logs

More, one command per API operation: exwave api functions --help`,
  env: `exwave env: the environments of your game, such as dev next to production

  env list                     The environments, and the one this folder uses
  env create <name>            Create an empty one, with its own data and the game's plan
  env delete <name> [--yes]    Delete one with everything in it; asks first
  env write [--env <name>] [--local] [--file .env] [--yes]
                               Write the values that [run] names in exwave.toml to a dotenv file

Choose one for this folder with exwave use <name>, or for one command with --env <name>.`,
  run: `exwave run [--env <name>] [--local] -- <command>: run your app with an environment's values

exwave.toml names the variables your app reads, and the environment gives the values:

  [run]
  EXWAVE_PUBLISHABLE_KEY = "publishable_key"
  EXWAVE_FUNCTIONS_URL = "functions_url"
  DATABASE_URL = "database_url"

  --env <name>    The environment (default: the one this folder uses)
  --local         Sign-in from exwave auth serve and functions from exwave functions serve,
                  on this computer; the database stays the environment's`,
  logs: `exwave logs: the game's logs

  logs                         Follow new lines live (Ctrl-C to stop)
  logs --since 1h              Read past lines instead (--no-follow: the last 100)

Filters, all optional:
  --level <level>              debug, info, warn, error, fatal (repeatable)
  --player <id>                Lines with metadata player_id (e.g. managed:2837…)
  --server <name>              Lines with metadata server
  --match <id>                 Lines with metadata match_id
  --fleet <name>               Lines with the fleet label (repeatable)
  --service <name>             Lines with the service label (repeatable)
  --function <name>            One function's lines
  --contains <text>            Lines whose message contains this text
  --limit <n>                  With --since or --no-follow: at most this many lines (default 100)
  --json                       One JSON object per line

More, one command per API operation: exwave api logs --help`,
  deploy: `exwave deploy: deploy what exwave.toml declares

  deploy                       Everything exwave.toml declares
  deploy settings              The database, player groups, player files and logs; says what
                               changes, then asks. Never deletes
  deploy functions             Bundle every function and make it live
  deploy assets                Send the assets folders and make them live, with the tags and
                               access rules of exwave.toml; says who gets what, then asks
  deploy server                Build the server image, push it and roll it out; asks first

  --tag <name>                 Server: the image tag (default: from git describe --tags)
  --name <name>                Assets: name the version, such as 1.4
  -m, --message <text>         Assets: say what changed, for your team
  --complete                   Assets, on a build machine: the folders here are complete, so
                               files that are not in them go
  --dry-run                    Settings and assets: say what would change, change nothing
  --undo-changes               Assets: also undo what somebody else changed (--yes does not)
  --force                      Assets: replace files that somebody made live outside your project
  --yes                        Do not ask before settings or files go live, or the server rollout
  --immediate                  Server: stop running sessions now (default: when each one ends)
  --source-version <text>      Functions: shown in Nexus next to the version (default: the git commit)

More: exwave functions --help, exwave assets --help, exwave server --help`,
  settings: SETTINGS_HELP,
  assets: ASSETS_HELP,
  ci: CI_HELP,
  server: SERVER_HELP,
  db: DB_HELP,
  auth: `exwave auth: player sign-in

  auth serve [--port 4010] [--game <slug>]   Run sign-in on this computer, with test players

More, one command per API operation: exwave api auth --help`,
};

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
      local: { type: "boolean" },
      "no-browser": { type: "boolean" },
      engine: { type: "string" },
      "no-follow": { type: "boolean" },
      server: { type: "string" },
      match: { type: "string" },
      fleet: { type: "string", multiple: true },
      service: { type: "string", multiple: true },
      function: { type: "string" },
      folder: { type: "string" },
      location: { type: "string" },
      "dry-run": { type: "boolean" },
      versions: { type: "boolean" },
      tag: { type: "string" },
      name: { type: "string" },
      "undo-changes": { type: "boolean" },
      complete: { type: "boolean" },
      image: { type: "string" },
      immediate: { type: "boolean" },
      build: { type: "string" },
      dockerfile: { type: "string" },
      role: { type: "string" },
      mongodb: { type: "boolean" },
      branch: { type: "string", multiple: true },
      directory: { type: "string" },
      install: { type: "string" },
      repository: { type: "string" },
      create: { type: "boolean" },
      force: { type: "boolean" },
      "no-activate": { type: "boolean" },
      "source-version": { type: "string" },
      yes: { type: "boolean", short: "y" },
      message: { type: "string", short: "m" },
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
    out.err(`${ui(out).c.red("Error:")} ${e.message}`);
  }
  return e.exitCode;
}

export async function main(
  rawArgv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: Output = consoleOutput,
  overrides: Partial<Context> = {},
): Promise<number> {
  // `exwave run [options] -- <command…>`: everything after `--` belongs to the command.
  let dash = rawArgv.indexOf("--");
  // --game is the flag's name; --platform stays as a hidden alias, which is what the
  // parsers below know. --no-input is global and read here.
  const before = (dash >= 0 ? rawArgv.slice(0, dash) : rawArgv)
    .map((a) => (a === "--game" ? "--platform" : a.startsWith("--game=") ? `--platform=${a.slice(7)}` : a));
  const noInput = before.includes("--no-input");
  const ownArgs = before.filter((a) => a !== "--no-input");
  const argv = dash >= 0 ? [...ownArgs, ...rawArgv.slice(dash)] : ownArgs;
  dash = argv.indexOf("--");
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const passthrough = dash >= 0 ? argv.slice(dash + 1) : [];
  const json = own.includes("--json");
  const output: Output = json ? { ...out, json: true, color: false } : out;
  const ctx: Context = { ...systemContext(cwd, env, output, { noInput }), ...overrides, out: output };
  if (noInput) ctx.prompt = undefined;

  // API commands (exwave api <service> [<group>…] <command> …) parse their own flags.
  const [first] = argv;
  const area = first === "fn" ? "functions" : first;
  const isHelp = (a: string) => a === "--help" || a === "-h";
  try {
    if (first === "api") {
      const rest = argv.slice(1);
      if (isArea(rest[0])) return await runArea(ctx, rest);
      return await runApi(ctx, rest);
    }
    if (first === "mcp") return await mcpCommand(ctx, argv.slice(1));
    if (first === "help") {
      const words = argv.slice(1).map((w) => (w === "fn" ? "functions" : w));
      if (words[0] === "api") {
        if (!isGroup(words.slice(1))) return await runApi(ctx, ["--help"]);
        output.out(areaHelp(words.slice(1)));
      } else output.out(TOP_HELP[words[0] ?? ""] ?? HELP);
      return EXIT.ok;
    }
    // `exwave logs` is the game's logs (a task); its API commands are under exwave api logs.
    if (area && area !== "logs" && (isArea(area) || GROUPS_WITH_API.has(area))) {
      const positional = argv.slice(1).filter((w) => !w.startsWith("-"));
      const second = positional[0];
      const helpAsked = argv.slice(1).some(isHelp);
      // `exwave functions`, `exwave auth --help`: the group's help (`exwave env` lists envs).
      if (GROUPS_WITH_API.has(area) && second === undefined && (helpAsked || area !== "env")) {
        output.out(TOP_HELP[area]!);
        return EXIT.ok;
      }
      if (!handWritten(area, second)) {
        const words = [area, ...positional].slice(0, 4).join(" ");
        throw new UsageError(
          isArea(area)
            ? `"exwave ${words}" moved to "exwave api ${words}". The API commands now live under exwave api (exwave api --help).`
            : `Unknown command "exwave ${words}". See: exwave ${area} --help`,
        );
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
    const message = (e as Error).message.replace(/'--platform <value>'/, "'--game <slug>'");
    return fail(output, new UsageError(`${message}${json ? "" : ". See: exwave --help"}`), json);
  }
  const { values: v, positionals: p } = parsed;
  if (v.version) {
    output.out(json ? JSON.stringify({ version: cliVersion() }) : cliVersion());
    return EXIT.ok;
  }
  if (v.help || p.length === 0) {
    output.out(TOP_HELP[p[0] ?? ""] ?? HELP);
    return EXIT.ok;
  }
  const envFlags = { env: v.env, org: v.org };
  const [group, command, ...args] = p;
  try {
    switch (group) {
      case "login":
        await login(ctx, { browser: !v["no-browser"] });
        return 0;
      case "init":
        await init(ctx, { game: v.platform, engine: v.engine, org: v.org, create: v.create, force: v.force }, afterInit);
        return 0;
      case "status":
        await status(ctx, { platform: v.platform, env: v.env, org: v.org });
        return 0;
      case "deploy":
        await deployTask(ctx, p.slice(1), {
          platform: v.platform,
          ...envFlags,
          sourceVersion: v["source-version"],
          tag: v.tag,
          name: v.name,
          message: v.message,
          undoChanges: v["undo-changes"],
          force: v.force,
          dryRun: v["dry-run"],
          complete: v.complete,
          location: v.location,
          yes: v.yes,
          immediate: v.immediate,
        });
        return 0;
      case "ci":
        return await ci(ctx, p.slice(1), {
          platform: v.platform,
          ...envFlags,
          branch: v.branch,
          directory: v.directory,
          install: v.install,
          build: v.build,
          repository: v.repository,
          yes: v.yes,
          force: v.force,
        });
      case "assets":
        await assets(ctx, p.slice(1), {
          platform: v.platform,
          ...envFlags,
          location: v.location,
          dryRun: v["dry-run"],
          force: v.force,
          yes: v.yes,
          versions: v.versions,
          complete: v.complete,
          name: v.name,
          message: v.message,
        });
        return 0;
      case "server":
        if (p.length === 1) {
          output.out(SERVER_HELP);
          return 0;
        }
        if (v.fleet && v.fleet.length > 1) throw new UsageError("Pass one --fleet.");
        await server(ctx, p.slice(1), {
          platform: v.platform,
          ...envFlags,
          tag: v.tag,
          image: v.image,
          fleet: v.fleet?.[0],
          create: v.create,
          port: v.port,
          immediate: v.immediate,
          yes: v.yes,
          build: v.build,
          dockerfile: v.dockerfile,
          engine: v.engine,
          force: v.force,
        });
        return 0;
      case "logs":
        if (p.length > 1) {
          throw new UsageError(`exwave logs takes flags only (see exwave logs --help). The API's logs commands moved to "exwave api logs ${p.slice(1).join(" ")}".`);
        }
        await gameLogs(ctx, {
          platform: v.platform,
          ...envFlags,
          follow: v["no-follow"] ? false : v.follow ? true : undefined,
          since: v.since,
          limit: v.limit ? Number(v.limit) : undefined,
          level: v.level,
          contains: v.contains,
          player: v.player,
          server: v.server,
          match: v.match,
          fleet: v.fleet,
          service: v.service,
          function: v.function,
          requestId: v["request-id"],
        });
        return 0;
      case "db":
        return await db(ctx, p.slice(1), {
          platform: v.platform,
          ...envFlags,
          role: v.role,
          mongodb: v.mongodb,
          help: v.help,
          yes: v.yes,
          dryRun: v["dry-run"],
          limit: v.limit === undefined ? undefined : Number(v.limit),
        });
      case "logout":
        await logout(ctx);
        return 0;
      case "whoami":
        await whoami(ctx);
        return 0;
      case "settings":
        await settings(ctx, p.slice(1), { platform: v.platform, ...envFlags, yes: v.yes });
        return 0;
      case "use":
        await use(ctx, command, { platform: v.platform, ...envFlags, clear: v.clear });
        return 0;
      case "run":
        return await runWithEnv(ctx, dash >= 0 ? passthrough : p.slice(1), { platform: v.platform, ...envFlags, local: v.local });
      case "env":
        switch (command) {
          case "list":
          case "ls":
          case undefined:
            await envList(ctx, { platform: v.platform, org: v.org });
            return 0;
          case "create":
            await envCreate(ctx, args[0], { platform: v.platform, org: v.org });
            return 0;
          case "delete":
            await envDelete(ctx, args[0], { platform: v.platform, org: v.org, yes: v.yes });
            return 0;
          case "write":
            await envWrite(ctx, { platform: v.platform, ...envFlags, local: v.local, file: v.file, yes: v.yes });
            return 0;
          default:
            throw new UsageError(`Unknown command "env ${command}".\n\n${TOP_HELP.env}`);
        }
      case "auth":
        if (command !== "serve") throw new UsageError(`Unknown command "auth ${command ?? ""}".\n\n${TOP_HELP.auth}`);
        return await authServe(ctx, { ...envFlags, port: port(v.port), platform: v.platform });
      case "functions":
      case "fn":
        return await functions(ctx, command, args, v, envFlags);
      default:
        throw new UsageError(`Unknown command "${group}". See: exwave --help`);
    }
  } catch (e) {
    if (e instanceof CliError) {
      // The page of the GitHub run shows this line. Without it, the page only has the exit code.
      if (group === "ci" && !json && onGitHub(ctx.env)) {
        output.err(annotation("error", e.message));
        return e.exitCode;
      }
      return fail(output, e, json);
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
  if (command === "ci") throw new UsageError(`exwave functions ci is now exwave ci, for functions and files: exwave ci ${args[0] ?? "--help"}`);
  const { out, env } = ctx;
  const config = loadConfig(ctx.cwd, env, { platform: v.platform, envName: v.env });
  const need = (what: string) => {
    const a = args[0];
    if (!a) throw new UsageError(`Missing ${what}. See: exwave functions --help`);
    return a;
  };
  /** The platform and key for commands that call Exwave (section 3.4). */
  const remote = async (changes = false) => {
    await bindRemote(ctx, config, { platform: v.platform, ...envFlags }, { changes });
    if (changes && config.bound?.account) sayTarget(ctx, config);
  };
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
      if (v.folder) config.functionsDir = resolve(ctx.cwd, v.folder);
      await remote(true);
      if (!v["no-activate"]) await assertBranchDeploys(ctx, config);
      await deploy(config, args, env, out, { activate: !v["no-activate"], sourceVersion: v["source-version"], fetchImpl: ctx.fetch });
      return 0;
    case "redeploy":
      need("function name");
      await remote(true);
      await redeploy(config, args, out);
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
      await remote(true);
      await rollback(config, need("function name"), args[1], out, ctx.fetch);
      if (!out.json) await sayPaused(ctx, config);
      return 0;
    case "delete":
      await remote(true);
      await remove(config, need("function name"), Boolean(v.yes), out);
      return 0;
    case "secrets":
      throw new UsageError("Functions take their variables from the sheets of the Variables page: exwave api game-servers variables --help");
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
      throw new UsageError(`Unknown command "functions ${command ?? ""}".\n\n${TOP_HELP.functions}`);
  }
}
