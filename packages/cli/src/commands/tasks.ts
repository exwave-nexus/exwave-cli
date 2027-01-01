import { assertBranchDeploys } from "../ci/followed.js";
import { ApiClient } from "../client.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { formatLine, LogsApi, parseSince } from "../logs.js";
import { bindRemote } from "../remote.js";
import { printJson } from "../output.js";
import { ui } from "../ui/print.js";
import { type AssetsDeployment, prepareAssetsDeploy } from "./assets.js";
import { dbMigrations, dbObjects, dbObjectsExport, dbObjectsImport, type DatabaseTarget } from "./db-objects.js";
import { deploy as deployFunctions, type DeployOptions } from "./deploy.js";
import { init } from "./init.js";
import { declaredParts, type Part, PARTS } from "./parts.js";
import { postgresConnect } from "./postgres.js";
import { prepareSettingsDeploy, type SettingsDeployment } from "./settings.js";
import { prepareServerDeploy, type ServerDeployment } from "./server.js";
import { targetName, type TaskFlags } from "./target.js";

export interface DeployTaskFlags extends TaskFlags {
  sourceVersion?: string;
  tag?: string;
  /** A name for the assets version. */
  name?: string;
  undoChanges?: boolean;
  /** Assets: the project's side counts when a file was changed live by hand. */
  force?: boolean;
  message?: string;
  dryRun?: boolean;
  complete?: boolean;
  location?: string;
  yes?: boolean;
  immediate?: boolean;
}

/**
 * `exwave deploy [settings] [functions] [assets] [server]`: deploys what exwave.toml declares,
 * or the parts named. Settings, assets and a server rollout ask first. Settings come first:
 * functions may need the database, and the access rules of files may name a new player group.
 * The server comes last: new servers find their functions and assets.
 */
export async function deployTask(ctx: Context, parts: string[], flags: DeployTaskFlags, opts: Pick<DeployOptions, "bundler" | "fetchImpl"> = {}): Promise<void> {
  const u = ui(ctx.out);
  for (const p of parts) if (!(PARTS as readonly string[]).includes(p)) throw new UsageError(`exwave deploy takes ${PARTS.join(", ")}, or nothing for all of them; not "${p}".`);
  if (flags.tag && parts.length === 1 && parts[0] === "assets") throw new UsageError("--tag names a server image. To name the assets version, pass --name.");
  const load = () => loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  let config = load();
  // The first upload of a new project: link it to its game here, instead of asking for another command.
  if (!config.project && ctx.prompt && parts.includes("assets")) {
    await init(ctx, { game: flags.platform, org: flags.org });
    config = load();
  }
  const project = config.project;
  const wanted = parts.length > 0 ? PARTS.filter((p) => parts.includes(p)) : declaredParts(config);
  if (flags.name !== undefined && wanted.length > 0 && !wanted.includes("assets")) throw new UsageError("--name names a version of the assets, and this deploys none.");
  if (flags.message !== undefined && wanted.length > 0 && !wanted.includes("assets")) throw new UsageError("--message is about a version of the assets, and this deploys none.");
  if (flags.dryRun && wanted.some((p) => p !== "assets" && p !== "settings")) throw new UsageError("--dry-run is for the settings and the assets only: exwave deploy settings --dry-run, exwave deploy assets --dry-run. Nothing was deployed.");
  if (wanted.length === 0) {
    throw new CliError(`Nothing to deploy: ${project ? `${PROJECT_FILE} declares no [functions], [assets], [server] or settings such as [database]` : `no ${PROJECT_FILE} here (run exwave init)`}.`, EXIT.usage);
  }

  // With --json, one part prints its own answer; several are gathered in one object.
  const results: Record<string, unknown> = {};
  const gather = ctx.out.json && wanted.length > 1;
  const part = async (name: Part, work: (c: Context) => Promise<void>) => {
    if (!gather) return work(ctx);
    const lines: string[] = [];
    await work({ ...ctx, out: { ...ctx.out, out: (l) => lines.push(l) } });
    results[name] = lines.length > 0 ? JSON.parse(lines.join("\n")) : null;
  };

  // Asset Storage takes the game's name as it is. A build machine's key may only write assets, and not list games.
  const known = ctx.env.EXWAVE_API_KEY && config.platform && wanted.every((p) => p === "assets");
  await bindRemote(ctx, config, flags, { changes: true, asWritten: Boolean(known) });
  // Every part goes to the same environment, also one that was picked from a list just now.
  if (config.bound?.account && config.envName) flags = { ...flags, env: config.envName };

  // Game servers never come from a push, so they are always deployed from here.
  if (!flags.dryRun && wanted.some((p) => p !== "server")) await assertBranchDeploys(ctx, config, wanted.includes("server") ? " For the game server alone: exwave deploy server" : "");

  let rollout: ServerDeployment | undefined;
  let serverContext = ctx;
  const serverLines: string[] = [];
  if (wanted.includes("server")) {
    if (gather) serverContext = { ...ctx, out: { ...ctx.out, out: (l) => serverLines.push(l) } };
    rollout = await prepareServerDeploy(serverContext, { platform: flags.platform, env: flags.env, org: flags.org, tag: flags.tag, yes: flags.yes, immediate: flags.immediate });
  }
  if (wanted.some((p) => p !== "server")) u.info(`Deploying to ${targetName(config)}`);

  let settings: SettingsDeployment | undefined;
  const settingsLines: string[] = [];
  if (wanted.includes("settings")) {
    const c = gather ? { ...ctx, out: { ...ctx.out, out: (l: string) => settingsLines.push(l) } } : ctx;
    settings = await prepareSettingsDeploy(c, config, flags);
  }

  let files: AssetsDeployment | undefined;
  const assetLines: string[] = [];
  const prepareFiles = async () => {
    if (!wanted.includes("assets")) return;
    const c = gather ? { ...ctx, out: { ...ctx.out, out: (l: string) => assetLines.push(l) } } : ctx;
    files = await prepareAssetsDeploy(c, { platform: flags.platform, env: flags.env, org: flags.org, location: flags.location, yes: flags.yes, name: flags.name, message: flags.message, force: flags.force, undoChanges: flags.undoChanges, dryRun: flags.dryRun, complete: flags.complete });
  };
  // Files are compared before the first change, unless the settings change what they are compared with.
  if (!settings?.pending) await prepareFiles();
  const beforeUpload = async () => {
    await settings?.run();
    if (settings?.pending) await prepareFiles();
  };
  if (!wanted.includes("functions")) await beforeUpload();
  else {
    await part("functions", (c) => deployFunctions(config, [], c.env, c.out, { activate: true, sourceVersion: flags.sourceVersion, beforeUpload, ...opts }));
  }
  await settings?.finish();
  if (gather && settingsLines.length > 0) results.settings = JSON.parse(settingsLines.join("\n"));
  if (files) {
    await files.run();
    if (gather) results.assets = JSON.parse(assetLines.join("\n"));
  }
  if (rollout) {
    await rollout.run();
    if (gather) results.server = JSON.parse(serverLines.join("\n"));
  }
  if (gather) printJson(ctx.out, results);
}

export interface GameLogsFlags extends TaskFlags {
  follow?: boolean;
  since?: string;
  limit?: number;
  level?: string[];
  contains?: string;
  player?: string;
  server?: string;
  match?: string;
  fleet?: string[];
  service?: string[];
  function?: string;
  requestId?: string;
  signal?: AbortSignal;
}

/**
 * `exwave logs`: the game's logs, followed live by default. `--since` or `--no-follow`
 * reads past lines instead. Filters: --level, --player, --server, --match, --fleet,
 * --service, --function, --contains.
 */
export async function gameLogs(ctx: Context, flags: GameLogsFlags): Promise<void> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  await bindRemote(ctx, config, flags);
  const key = config.logsApiKey ?? config.apiKey;
  if (!key) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY (logs: read).", EXIT.auth);
  const client = new LogsApi(config.apiUrl, key, config.platform!, ctx.fetch);
  const filter = {
    function: flags.function,
    level: flags.level,
    contains: flags.contains,
    requestId: flags.requestId,
    labels: { fleet: flags.fleet, service: flags.service },
    metadata: { player_id: flags.player, server: flags.server, match_id: flags.match },
  };
  const out = ctx.out;
  const follow = flags.follow ?? flags.since === undefined;
  if (follow) {
    ui(out).info(`Following ${targetName(config)}'s logs. Ctrl-C to stop; the stream closes after 10 minutes.`);
    await client.tail(
      filter,
      {
        onLines: (lines) => lines.forEach((l) => out.out(out.json ? JSON.stringify(l) : formatLine(l, out.color))),
        onDropped: (n) => ui(out).warn(`${n} lines skipped under load`),
      },
      flags.signal,
    );
    return;
  }
  let start: number | undefined;
  try {
    start = flags.since ? parseSince(flags.since) : undefined;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const lines = await client.query(filter, { start, limit: flags.limit ?? 100 });
  if (out.json) return out.out(JSON.stringify({ data: lines }, null, 2));
  if (lines.length === 0) return out.err("No lines in this time range.");
  for (const l of lines.reverse()) out.out(formatLine(l, out.color));
}

interface Database {
  id: string;
  name?: string | null;
  state?: string;
  region?: string;
  tier?: string;
}

/** The database a db command acts on: the one named, the game's only one, or the one picked. */
async function pickDatabase(ctx: Context, flags: TaskFlags, id: string | undefined): Promise<{ db: Database; config: Config }> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  await bindRemote(ctx, config, flags);
  if (id) return { db: { id }, config };
  const client = new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch);
  const dbs = await client.all<Database>("platforms.postgresql.list", { path: { platform: config.platform! } }, "Listing databases");
  if (dbs.length === 0) throw new CliError("This game has no database yet. Create one in Nexus, or with: exwave api postgres create", EXIT.notFound);
  if (dbs.length === 1) return { db: dbs[0]!, config };
  if (!ctx.prompt) throw new UsageError(`This game has ${dbs.length} databases: name one (${dbs.map((d) => d.id).join(", ")}).`);
  const i = await ctx.prompt.select(
    "Which database?",
    dbs.map((d) => ({ label: d.name ?? d.id, hint: [d.region, d.tier, d.state].filter(Boolean).join(", ") })),
  );
  return { db: dbs[i]!, config };
}

export const DB_HELP = `exwave db: the game's PostgreSQL database

  db open [database_id]       Open its tables in Nexus
  db url [database_id]        Print its connection URL
  db connect [database_id]    Open psql here (mongosh with --mongodb)
  db migrations [database_id] The changes made to its tables, newest first (--limit, default 50)
  db objects [database_id]    Its JSON objects and their fields
  db objects export [file] [database_id]
                              Save the objects' definitions to a file (else printed), no player data
  db objects import <file> [database_id]
                              Add them to this game: shows the changes, then asks. Never removes

Flags for url and connect:
  --role app|read_only|owner  The role to connect as (default app)
  --mongodb                   The MongoDB compatible URL instead

Flags for objects import:
  --dry-run                   Show the changes, import nothing
  --yes                       Do not ask

The database is the game's only one unless you name it; with several, it asks.
Copying a whole database in or out arrives in a later release. More: exwave api postgres --help`;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface DbFlags extends TaskFlags {
  role?: string;
  mongodb?: boolean;
  help?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  limit?: number;
}

/** `exwave db objects [list | export [file] | import <file>] [database_id]`. */
async function dbObjectsCommand(ctx: Context, argv: string[], flags: DbFlags): Promise<number> {
  const [action, ...rest] = argv;
  const known = action === "list" || action === "export" || action === "import";
  if (!known && action !== undefined && !UUID.test(action)) throw new UsageError(`Unknown command "exwave db objects ${action}". See: exwave db --help`);
  const args = known ? rest : argv;
  // A database ID alone is the database, not a file to write.
  const file = action === "import" || (action === "export" && !UUID.test(args[0] ?? "")) ? args.shift() : undefined;
  if (action === "import" && !file) throw new UsageError("Missing the file. Usage: exwave db objects import <file> [database_id]");
  if (args.length > 1) throw new UsageError("Too many arguments. See: exwave db --help");
  const target = await databaseTarget(ctx, flags, args[0]);
  if (action === "export") return dbObjectsExport(ctx, target, file);
  if (action === "import") return dbObjectsImport(ctx, target, file!, flags);
  return dbObjects(ctx, target);
}

async function databaseTarget(ctx: Context, flags: TaskFlags, id: string | undefined): Promise<DatabaseTarget> {
  const { db: database, config } = await pickDatabase(ctx, flags, id);
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  return { client: new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch), platform: config.platform!, databaseId: database.id, game: targetName(config) };
}

/** `exwave db open|url|connect|migrations [database_id]` and `exwave db objects …`. */
export async function db(ctx: Context, argv: string[], flags: DbFlags): Promise<number> {
  const [command, id, ...more] = argv;
  if (!command || flags.help) {
    ctx.out.out(DB_HELP);
    return EXIT.ok;
  }
  if (command === "objects") return dbObjectsCommand(ctx, argv.slice(1), flags);
  if (more.length > 0) throw new UsageError(`Too many arguments. See: exwave db --help`);
  const pass = (extra: string[]) => [
    ...extra,
    ...(flags.platform ? ["--platform", flags.platform] : []),
    ...(flags.env ? ["--env", flags.env] : []),
    ...(flags.org ? ["--org", flags.org] : []),
    ...(flags.role ? ["--role", flags.role] : []),
    ...(flags.mongodb ? ["--mongodb"] : []),
    ...(ctx.out.json ? ["--json"] : []),
  ];
  switch (command) {
    case "open": {
      const { db: database, config } = await pickDatabase(ctx, flags, id);
      const { account, slug } = config.bound!;
      const org = account ? (await account.organization()).slug : undefined;
      if (!org) throw new CliError("Could not tell which organization the game belongs to. Run exwave login (an API key alone does not say).");
      const url = `${ctx.nexusUrl}/app/org/${org}/platform/${slug}/postgresql/${database.id}/tables`;
      if (ctx.out.json) {
        ctx.out.out(JSON.stringify({ url, database_id: database.id }));
        return EXIT.ok;
      }
      ctx.openUrl(url);
      ui(ctx.out).ok(`Opened the tables of ${database.name ?? database.id} in Nexus`);
      ctx.out.out(url);
      return EXIT.ok;
    }
    case "url":
    case "connect": {
      const { db: database } = await pickDatabase(ctx, flags, id);
      return postgresConnect(ctx, pass([database.id, ...(command === "url" ? ["--print"] : [])]));
    }
    case "migrations":
      return dbMigrations(ctx, await databaseTarget(ctx, flags, id), flags.limit);
    case "import":
    case "export":
      throw new CliError(`exwave db ${command} is not available yet: it comes with exwave export in a later release.`, EXIT.usage);
    default:
      throw new UsageError(`Unknown command "exwave db ${command}". See: exwave db --help`);
  }
}
