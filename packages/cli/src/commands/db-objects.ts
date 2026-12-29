import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ApiClient } from "../client.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson, table } from "../output.js";
import { ui } from "../ui/print.js";

/**
 * `exwave db migrations` and `exwave db objects`. The service compares, checks and writes
 * the SQL; these commands send the file and show the answer.
 */

/** The database a command acts on, and how to reach it. */
export interface DatabaseTarget {
  client: ApiClient;
  platform: string;
  databaseId: string;
  /** The game's name, for messages. */
  game: string;
}

interface Field {
  name: string;
  type: string;
  start: unknown;
  min: number | null;
  max: number | null;
}

interface JsonObject {
  name: string;
  fields: Field[];
  stored: number;
  /** Counting stopped at `stored`: there are at least that many. */
  stored_is_minimum: boolean;
}

type Change =
  | { do: "create_object"; object: string; fields: Field[] }
  | { do: "add_field"; object: string; field: Field }
  | { do: "change_field"; object: string; before: Field; after: Field }
  | { do: "remove_field"; object: string; field: Field }
  | { do: "remove_object"; object: string };

interface Conflict {
  object: string;
  field: string;
  reason: string;
  here: string | null;
  in_file: string | null;
}

interface ImportAnswer {
  revision: number;
  applied: boolean;
  changes: Change[];
  only_here: { object: string; field: string | null }[];
  conflicts: Conflict[];
}

interface Migration {
  name: string;
  source: string;
  tool: string | null;
  at: string | null;
  result: string;
  error: string | null;
  changed_by: string | null;
}

const TOOLS: Record<string, string> = { atlas: "Atlas", drizzle: "Drizzle", prisma: "Prisma", ef_core: "EF Core", flyway: "Flyway" };

const typeName = (type: string | null) => (type === "yes_no" ? "yes/no" : (type ?? "?").replace(/_/g, " "));
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const path = (t: DatabaseTarget) => ({ platform: t.platform, database_id: t.databaseId });

/** "starts at 0, min 0". Dates, lists and objects have no start value to choose. */
function rules(f: Field): string {
  const start = ["date", "list", "object"].includes(f.type) ? [] : [`starts at ${JSON.stringify(f.start)}`];
  return [...start, ...(f.min === null ? [] : [`min ${f.min}`]), ...(f.max === null ? [] : [`max ${f.max}`])].join(", ");
}

const describe = (f: Field) => [typeName(f.type), rules(f)].filter(Boolean).join(", ");

/** `exwave db migrations [database_id] [--limit n]`: newest first. */
export async function dbMigrations(ctx: Context, t: DatabaseTarget, limit = 50): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a whole number, 1 or more.");
  // One more than asked, to know whether older ones exist.
  const found = await t.client.all<Migration>(
    "platforms.postgresql.migrations.list",
    { path: path(t), query: { limit: String(Math.min(limit + 1, 200)) } },
    "Listing migrations",
    limit + 1,
  );
  const shown = found.slice(0, limit);
  if (ctx.out.json) {
    printJson(ctx.out, { data: shown });
    return EXIT.ok;
  }
  if (shown.length === 0) {
    ctx.out.err("No migrations yet.");
    return EXIT.ok;
  }
  const rows = shown.map((m) => {
    const from = m.source === "nexus" ? `Nexus${m.changed_by ? ` (${m.changed_by})` : ""}` : (TOOLS[m.tool ?? ""] ?? m.tool ?? "-");
    const result = m.result.replace(/_/g, " ");
    return [m.at ? new Date(m.at).toISOString().slice(0, 16).replace("T", " ") : "-", m.name, from, m.error ? `${result}: ${m.error.replace(/\s+/g, " ").trim()}` : result];
  });
  for (const line of table([["DATE (UTC)", "NAME", "FROM", "RESULT"], ...rows])) ctx.out.out(line);
  if (found.length > limit) ctx.out.err(`Older ones exist. Show more with --limit ${limit * 2}.`);
  return EXIT.ok;
}

/** `exwave db objects [database_id]`: each object with its fields. */
export async function dbObjects(ctx: Context, t: DatabaseTarget): Promise<number> {
  let objects: JsonObject[];
  try {
    objects = await t.client.all<JsonObject>("platforms.postgresql.objects.list", { path: path(t) }, "Listing JSON objects");
  } catch (e) {
    // The game has its own schema named exwave: a state to explain, not a failure.
    if (ctx.out.json || !(e instanceof CliError) || e.apiError?.code !== "schema_name_taken") throw e;
    ui(ctx.out).warn(e.apiError.message);
    return EXIT.conflict;
  }
  if (ctx.out.json) {
    printJson(ctx.out, { data: objects });
    return EXIT.ok;
  }
  if (objects.length === 0) {
    ctx.out.err(`No JSON objects yet. Create one in Nexus, or with: exwave api postgres objects create ${t.databaseId}`);
    return EXIT.ok;
  }
  objects.forEach((o, i) => {
    if (i > 0) ctx.out.out("");
    ctx.out.out(`${o.name} (${o.stored_is_minimum ? "at least " : ""}${o.stored} stored)`);
    for (const line of table(o.fields.map((f) => [f.name, typeName(f.type), rules(f)]))) ctx.out.out(`  ${line.trimEnd()}`);
  });
  return EXIT.ok;
}

/** `exwave db objects export [file] [database_id]`: the definitions, to a file or stdout. */
export async function dbObjectsExport(ctx: Context, t: DatabaseTarget, file: string | undefined): Promise<number> {
  const definitions = await t.client.json<{ objects: unknown[] }>("platforms.postgresql.objects.export", { path: path(t) }, "Exporting JSON objects");
  if (!file || file === "-") {
    printJson(ctx.out, definitions);
    return EXIT.ok;
  }
  try {
    writeFileSync(resolve(ctx.cwd, file), `${JSON.stringify(definitions, null, 2)}\n`);
  } catch (e) {
    throw new CliError(`Could not write ${file}: ${(e as Error).message}`);
  }
  if (ctx.out.json) printJson(ctx.out, { file, objects: definitions.objects.length });
  else ui(ctx.out).ok(`Wrote ${count(definitions.objects.length, "object")} of ${t.game} to ${file} (definitions only, no player data)`);
  return EXIT.ok;
}

function readDefinitions(ctx: Context, file: string): unknown {
  let text: string;
  try {
    text = readFileSync(resolve(ctx.cwd, file), "utf8");
  } catch (e) {
    throw new UsageError(`Could not read ${file}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new CliError(`${file} is not JSON: ${(e as Error).message}`, EXIT.invalid);
  }
}

function changeLines(c: Change): string[] {
  switch (c.do) {
    case "create_object":
      return [`+ ${c.object}: new object`, ...c.fields.map((f) => `    ${f.name}: ${describe(f)}`)];
    case "add_field":
      return [`+ ${c.object}.${c.field.name}: ${describe(c.field)}`];
    case "change_field": {
      const value = (v: unknown) => (v === null ? "none" : JSON.stringify(v));
      const parts = (["start", "min", "max"] as const)
        .filter((k) => c.before[k] !== c.after[k])
        .map((k) => `${k === "start" ? "start value" : k} from ${value(c.before[k])} to ${value(c.after[k])}`);
      return [`~ ${c.object}.${c.after.name}: ${parts.join(", ")}`];
    }
    case "remove_field":
      return [`- ${c.object}.${c.field.name}`];
    case "remove_object":
      return [`- ${c.object}`];
  }
}

function conflictLine(c: Conflict): string {
  const name = `${c.object}.${c.field}`;
  if (c.reason === "different_type") return `${name} is ${typeName(c.here)} in this game, but ${typeName(c.in_file)} in the file`;
  if (c.reason === "values_outside_limits") return `${name} has stored values outside the file's limits`;
  return `${name}: ${c.reason.replace(/_/g, " ")}`;
}

/**
 * `exwave db objects import <file> [database_id]`: shows what the file would change, asks,
 * then applies all of it or nothing. --dry-run stops before asking.
 */
export async function dbObjectsImport(ctx: Context, t: DatabaseTarget, file: string, flags: { yes?: boolean; dryRun?: boolean }): Promise<number> {
  const out = ctx.out;
  const u = ui(out);
  const definitions = readDefinitions(ctx, file);
  const send = (body: { dry_run: boolean; expected_revision?: number }) =>
    t.client.json<ImportAnswer>("platforms.postgresql.objects.import", { path: path(t), body: { file: definitions, file_name: basename(file), ...body } }, `Importing ${file}`);

  const plan = await send({ dry_run: true });
  if (!out.json) {
    for (const c of plan.changes) for (const line of changeLines(c)) out.out(line);
    if (plan.only_here.length > 0) u.info(`Only in ${t.game}, kept: ${plan.only_here.map((x) => (x.field ? `${x.object}.${x.field}` : x.object)).join(", ")}`);
  }
  if (plan.conflicts.length > 0) {
    const error = new CliError(`${file} does not fit ${t.game}, so nothing was imported:\n${plan.conflicts.map((c) => `  ${conflictLine(c)}`).join("\n")}`, EXIT.conflict);
    error.apiError = { code: "import_conflict", message: error.message, details: { conflicts: plan.conflicts } };
    throw error;
  }
  if (flags.dryRun || plan.changes.length === 0) {
    if (out.json) printJson(out, plan);
    else if (plan.changes.length === 0) u.ok(`${t.game} already has everything in ${file}`);
    else u.info("Dry run: nothing was imported.");
    return EXIT.ok;
  }

  const what = `${count(plan.changes.length, "change")} into ${t.game}`;
  if (!flags.yes) {
    if (!ctx.prompt || out.json) throw new UsageError(`Import ${what}? Run again with --yes to confirm.`);
    if (!(await ctx.prompt.confirm(`Import ${what}?`))) throw new CliError("Cancelled.", EXIT.error);
  }
  let done: ImportAnswer;
  try {
    // Refused if the objects changed since the list above, so what was shown is what is applied.
    done = await send({ dry_run: false, expected_revision: plan.revision });
  } catch (e) {
    if (e instanceof CliError && e.apiError?.code === "objects_changed") {
      e.message = `The objects of ${t.game} changed in the meantime, so nothing was imported. Run this again to see the new changes.`;
    }
    throw e;
  }
  if (out.json) printJson(out, done);
  else u.ok(`Imported ${count(done.changes.length, "change")} into ${t.game}`);
  return EXIT.ok;
}
