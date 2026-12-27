import { existsSync } from "node:fs";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { formatLine, LogsApi, parseSince } from "../logs.js";
import { bindRemote, findPlatform } from "../remote.js";
import { printJson } from "../output.js";
import { ui } from "../ui/print.js";
import { deployAssets } from "./assets.js";
import { listLocalFunctions } from "./bundle.js";
import { suggestCi } from "./functions-ci.js";
import { deploy as deployFunctions, type DeployOptions } from "./deploy.js";
import { postgresConnect } from "./postgres.js";
import { prepareServerDeploy, type ServerDeployment } from "./server.js";
import { targetName, type TaskFlags } from "./target.js";

const PARTS = ["functions", "assets", "server"] as const;
type Part = (typeof PARTS)[number];

export interface DeployTaskFlags extends TaskFlags {
  sourceVersion?: string;
  tag?: string;
  location?: string;
  yes?: boolean;
  immediate?: boolean;
}

/**
 * `exwave deploy [functions] [assets] [server]`: deploys what exwave.toml declares, or the
 * parts named. Functions and assets go live straight away. A server rollout asks first,
 * before anything is deployed, and comes last: new servers find their functions and assets.
 */
export async function deployTask(ctx: Context, parts: string[], flags: DeployTaskFlags, opts: Pick<DeployOptions, "bundler" | "fetchImpl"> = {}): Promise<void> {
  const u = ui(ctx.out);
  for (const p of parts) if (!(PARTS as readonly string[]).includes(p)) throw new UsageError(`exwave deploy takes ${PARTS.join(", ")}, or nothing for all of them; not "${p}".`);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  const project = config.project;
  const declared: Part[] = [];
  if (project?.functions || (!project && existsSync(config.functionsDir)) || listLocalFunctions(config).length > 0) declared.push("functions");
  if (project?.assets) declared.push("assets");
  if (project?.server) declared.push("server");
  const wanted = parts.length > 0 ? PARTS.filter((p) => parts.includes(p)) : declared;
  if (wanted.length === 0) {
    throw new CliError(`Nothing to deploy: ${project ? `${PROJECT_FILE} declares no [functions], [assets] or [server]` : `no ${PROJECT_FILE} here (run exwave init)`}.`, EXIT.usage);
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

  let rollout: ServerDeployment | undefined;
  let serverContext = ctx;
  const serverLines: string[] = [];
  if (wanted.includes("server")) {
    if (gather) serverContext = { ...ctx, out: { ...ctx.out, out: (l) => serverLines.push(l) } };
    rollout = await prepareServerDeploy(serverContext, { platform: flags.platform, env: flags.env, org: flags.org, tag: flags.tag, yes: flags.yes, immediate: flags.immediate });
  }
  await bindRemote(ctx, config, flags);
  if (wanted.some((p) => p !== "server")) u.info(`Deploying to ${targetName(config)}`);
  if (wanted.includes("functions")) {
    await part("functions", (c) => deployFunctions(config, [], c.env, c.out, { activate: true, sourceVersion: flags.sourceVersion, ...opts }));
  }
  if (wanted.includes("assets")) await part("assets", (c) => deployAssets(c, { platform: flags.platform, env: flags.env, org: flags.org, tag: flags.tag, location: flags.location }));
  if (rollout) {
    await rollout.run();
    if (gather) results.server = JSON.parse(serverLines.join("\n"));
  }
  if (gather) printJson(ctx.out, results);
  if (wanted.includes("functions")) await suggestCi(ctx, config);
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
  await bindRemote(ctx, config, flags, undefined);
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
  await bindRemote(ctx, config, flags, undefined);
  if (id) return { db: { id }, config };
  const { ApiClient } = await import("../client.js");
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

Flags for url and connect:
  --role app|read_only|owner  The role to connect as (default app)
  --mongodb                   The MongoDB compatible URL instead

The database is the game's only one unless you name it; with several, it asks.
Import and export arrive in a later release. More: exwave api postgres --help`;

/** `exwave db open|url|connect [database_id]`. */
export async function db(ctx: Context, argv: string[], flags: TaskFlags & { role?: string; mongodb?: boolean; help?: boolean }): Promise<number> {
  const [command, id, ...more] = argv;
  if (!command || flags.help) {
    ctx.out.out(DB_HELP);
    return EXIT.ok;
  }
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
      const found = await findPlatform(ctx, config.platform!);
      const org = found.account ? (await found.account.organization()).slug : undefined;
      if (!org) throw new CliError("Could not tell which organization the game belongs to. Run exwave login (an API key alone does not say).");
      const url = `${ctx.nexusUrl}/app/org/${org}/platform/${found.platform.slug}/postgresql/${database.id}/tables`;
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
    case "import":
    case "export":
      throw new CliError(`exwave db ${command} is not available yet: it comes with exwave export in a later release.`, EXIT.usage);
    default:
      throw new UsageError(`Unknown command "exwave db ${command}". See: exwave db --help`);
  }
}
