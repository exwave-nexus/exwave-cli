import { ApiClient } from "../client.js";
import { loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError } from "../errors.js";
import { readProjectEnv } from "../project.js";
import { bindRemote, findPlatform } from "../remote.js";
import { ui } from "../ui/print.js";

interface Services {
  auth: { state: string };
  postgresql: { state: string; database_id: string | null };
  asset_storage: { state: string };
}

interface FunctionItem {
  name: string;
  updated_at?: string | null;
}

interface Database {
  id: string;
  state?: string;
  tier?: string;
  region?: string;
  mongodb?: { enabled?: boolean; state?: string | null };
}

interface Fleet {
  id: string;
  name?: string;
  state?: string;
}

export interface StatusReport {
  game: { id: string; slug: string; name: string };
  env: string | null;
  project_file: string | null;
  sign_in: { state: string };
  database: { state: string; id: string | null; mongodb: boolean | null };
  files: { state: string };
  functions: { count: number | null; names: string[]; last_updated: string | null };
  servers: { fleets: number | null; names: string[] };
}

/** "3 minutes ago", "2 days ago": rough, for people. */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return unit(Math.round(s / 60), "minute");
  if (s < 86400) return unit(Math.round(s / 3600), "hour");
  return unit(Math.round(s / 86400), "day");
}

/**
 * `exwave status`: the game this folder uses and the state of each part: sign-in,
 * database, files, functions, servers. A part the key cannot read shows as unknown.
 */
export async function status(ctx: Context, flags: { platform?: string; env?: string; org?: string }): Promise<StatusReport> {
  const u = ui(ctx.out);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  const spin = u.spinner("Reading the game's state");
  let report: StatusReport;
  try {
    await bindRemote(ctx, config, flags, undefined);
    if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.");
    const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
    const path = { platform: config.platform! };
    const [found, services, fns, dbs, fleets] = await Promise.allSettled([
      ctx.env.EXWAVE_API_KEY ? Promise.resolve(undefined) : findPlatform(ctx, config.platform!),
      client.json<{ services: Services }>("platforms.services.get", { path }),
      client.all<FunctionItem>("functions.list", { path }),
      client.all<Database>("platforms.postgresql.list", { path }),
      client.all<Fleet>("platforms.fleets.list", { path }),
    ]);
    const value = <T>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : undefined);
    const platform = value(found)?.platform;
    const svc = value(services)?.services;
    const fnList = value(fns);
    const dbList = value(dbs);
    const fleetList = value(fleets);
    const db = dbList?.find((d) => d.id === svc?.postgresql.database_id) ?? dbList?.[0];
    const last = fnList
      ?.map((f) => f.updated_at)
      .filter((d): d is string => Boolean(d))
      .sort()
      .at(-1);
    report = {
      game: { id: config.platform!, slug: platform?.slug ?? config.project?.game ?? config.platform!, name: platform?.name ?? platform?.slug ?? config.platform! },
      env: flags.env ?? ctx.env.EXWAVE_ENV ?? readProjectEnv(ctx.cwd)?.value.environment ?? null,
      project_file: config.project ? `${config.root}/${PROJECT_FILE}` : null,
      sign_in: { state: svc?.auth.state ?? "unknown" },
      database: { state: db?.state ?? svc?.postgresql.state ?? "unknown", id: db?.id ?? svc?.postgresql.database_id ?? null, mongodb: db ? Boolean(db.mongodb?.enabled) : null },
      files: { state: svc?.asset_storage.state ?? "unknown" },
      functions: { count: fnList?.length ?? null, names: (fnList ?? []).map((f) => f.name), last_updated: last ?? null },
      servers: { fleets: fleetList?.length ?? null, names: (fleetList ?? []).map((f) => f.name ?? f.id) },
    };
    spin.stop();
  } catch (e) {
    spin.stop();
    throw e;
  }

  if (ctx.out.json) {
    ctx.out.out(JSON.stringify(report, null, 2));
    return report;
  }
  const { s, c } = u;
  const mark = (state: string) => (state === "ready" ? c.green(s.ok) : state === "missing" ? c.dim(s.radioOff) : c.yellow(s.warn));
  const words = (state: string) => (state === "ready" ? "ready" : state === "missing" ? c.dim("not set up") : c.yellow(state === "unknown" ? "unknown (no answer, or no permission)" : state));
  const row = (label: string, state: string, text: string) => ctx.out.out(`  ${mark(state)} ${label.padEnd(10)} ${text}`);

  ctx.out.out(`${c.bold(report.game.name)} ${c.dim(`(${report.game.slug})`)}${report.env ? `  env ${report.env}` : ""}`);
  ctx.out.out("");
  row("Sign-in", report.sign_in.state, words(report.sign_in.state));
  const dbState = report.database.id ? (report.database.state === "ready" || report.database.state === "active" ? "ready" : report.database.state) : "missing";
  row("Database", dbState, report.database.id ? `${words(dbState)}${report.database.mongodb ? ", MongoDB compatible" : ""}  ${c.dim(report.database.id)}` : words("missing"));
  row("Files", report.files.state, words(report.files.state));
  const f = report.functions;
  row(
    "Functions",
    f.count === null ? "unknown" : f.count > 0 ? "ready" : "missing",
    f.count === null ? words("unknown") : f.count === 0 ? c.dim("none deployed") : `${f.count} deployed${f.last_updated ? `, last ${ago(f.last_updated)}` : ""}  ${c.dim(f.names.slice(0, 5).join(", ") + (f.names.length > 5 ? ", …" : ""))}`,
  );
  const sv = report.servers;
  row(
    "Servers",
    sv.fleets === null ? "unknown" : sv.fleets > 0 ? "ready" : "missing",
    sv.fleets === null ? words("unknown") : sv.fleets === 0 ? c.dim("no fleets") : `${sv.fleets} fleet${sv.fleets === 1 ? "" : "s"}  ${c.dim(sv.names.join(", "))}`,
  );
  if (!report.project_file) {
    ctx.out.out("");
    ctx.out.out(c.dim(`This folder has no ${PROJECT_FILE}: run exwave init to link it to this game.`));
  }
  return report;
}
