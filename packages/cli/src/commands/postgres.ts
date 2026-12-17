import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { operation } from "../operations.js";
import { type ParsedArgs, target } from "./api.js";

/**
 * Hand-written PostgreSQL commands:
 *
 *   exwave postgres connect <database_id> [--role app|read_only|owner] [--mongodb] [--print]
 *   exwave postgres mongodb on|off <database_id> [--yes]
 *
 * The rest of `exwave postgres` comes from the command table (src/commands-table.ts).
 */

const ROLES = ["app", "read_only", "owner"];

const RESTART = "Your database restarts, which takes a few seconds.";

function parse(
  argv: string[],
  extra: Record<string, { type: "string" | "boolean"; short?: string }>,
): { values: Record<string, string | boolean | undefined>; positionals: string[] } {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        platform: { type: "string" },
        env: { type: "string" },
        org: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        ...extra,
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function common(values: Record<string, unknown>): ParsedArgs {
  return {
    positionals: [],
    common: { platform: values.platform as string | undefined, env: values.env as string | undefined, org: values.org as string | undefined },
    query: {},
    headers: {},
    fields: {},
  };
}

/** The full path of `name` on PATH, or undefined. */
export function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = join(dir, name + ext);
      try {
        accessSync(file, constants.X_OK);
        return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Runs a program in this terminal and returns its exit code. */
function runInTerminal(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: "inherit", env });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

export const CONNECT_HELP = `Usage: exwave postgres connect <database_id> [--role app|read_only|owner] [--mongodb] [--print]

Connects to a database as a role (app by default): opens psql, or mongosh with
--mongodb, when it is on your PATH and this is a terminal. Otherwise, or with
--print, prints the connection URL (password included: keep it out of logs).

  --role <role>      app for your servers and functions, read_only for reporting, owner for migrations
  --mongodb          The MongoDB URL (needs MongoDB compatible on: exwave postgres mongodb on <database_id>)
  --print            Print the URL, never open psql or mongosh
  --json             Print {"url": …}
  --platform <slug|uuid>   else EXWAVE_PLATFORM, exwave.json, or the env's platform`;

export const MONGODB_HELP = `Usage: exwave postgres mongodb on|off <database_id> [--yes]

MongoDB compatible: the database also answers MongoDB drivers at
<database>.mongo.eu.exwave.net:27017, with the same roles and passwords.
Change streams are not supported.

  on     Turns it on. ${RESTART}
  off    Turns it off, also with a restart. The database must have no collections
         left (exwave postgres collections <database_id> lists them).

  --yes              Confirm without asking (needed without a terminal)
  --json             Print the API's answer
  --platform <slug|uuid>   else EXWAVE_PLATFORM, exwave.json, or the env's platform

Then: exwave postgres connect <database_id> --mongodb`;

/** `exwave postgres connect <database_id>`. */
export async function postgresConnect(ctx: Context, argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, { role: { type: "string" }, mongodb: { type: "boolean" }, print: { type: "boolean" } });
  if (values.help) {
    ctx.out.out(CONNECT_HELP);
    return EXIT.ok;
  }
  const [id, ...more] = positionals;
  if (!id || more.length > 0) throw new UsageError(`${id ? "Too many" : "Missing"} arguments. Usage: exwave postgres connect <database_id> [--role app|read_only|owner] [--mongodb] [--print]`);
  const role = (values.role as string | undefined) ?? "app";
  if (!ROLES.includes(role)) throw new UsageError(`--role must be one of ${ROLES.join(", ")}, got "${role}".`);
  const mongodb = Boolean(values.mongodb);

  const op = operation("platforms.postgresql.connection");
  const { client, platform } = await target(ctx, op, common(values));
  const answer = await client.json<{ connection: { url: string; mongodb_uri?: string } }>(op, {
    path: { platform: platform!, database_id: id },
    body: { role },
  });
  const url = mongodb ? answer.connection.mongodb_uri : answer.connection.url;
  if (!url) {
    throw new CliError(`MongoDB compatible is off for database ${id}. Turn it on with: exwave postgres mongodb on ${id}`, EXIT.conflict);
  }
  if (values.json) {
    ctx.out.out(JSON.stringify({ url }));
    return EXIT.ok;
  }
  const tool = mongodb ? "mongosh" : "psql";
  const file = !values.print && ctx.prompt ? findExecutable(tool, ctx.env) : undefined;
  if (!file) {
    ctx.out.out(url);
    if (!values.print && ctx.prompt) ctx.out.err(`Install ${tool} to connect from here; the URL above works with any ${mongodb ? "MongoDB driver" : "PostgreSQL client"}.`);
    return EXIT.ok;
  }
  ctx.out.err(`Connecting as ${role} with ${tool}…`);
  return (ctx.run ?? runInTerminal)(file, [url], ctx.env);
}

/** `exwave postgres mongodb on|off <database_id>`. */
export async function postgresMongodb(ctx: Context, argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, { yes: { type: "boolean", short: "y" } });
  const [action, id, ...more] = positionals;
  if (values.help || !action) {
    ctx.out.out(MONGODB_HELP);
    return EXIT.ok;
  }
  if (action !== "on" && action !== "off") throw new UsageError(`Unknown command "exwave postgres mongodb ${action}". Usage: exwave postgres mongodb on|off <database_id>`);
  if (!id || more.length > 0) throw new UsageError(`${id ? "Too many" : "Missing"} arguments. Usage: exwave postgres mongodb ${action} <database_id>`);
  const on = action === "on";

  if (!values.yes) {
    const question = `Turn MongoDB compatible ${action} for database ${id}? ${RESTART}`;
    if (!ctx.prompt) throw new UsageError(`${question} Run again with --yes to confirm.`);
    if (!(await ctx.prompt.confirm(question))) throw new CliError("Cancelled.", EXIT.error);
  }

  const op = operation("platforms.postgresql.update");
  const { client, platform } = await target(ctx, op, common(values));
  let result;
  try {
    result = await client.call(op, { path: { platform: platform!, database_id: id }, body: { mongodb: on } }, `Turning MongoDB compatible ${action}`);
  } catch (e) {
    if (e instanceof CliError && e.apiError?.code === "mongodb_collections_exist") {
      const count = (e.apiError.details as { collection_count?: unknown } | undefined)?.collection_count;
      const n = typeof count === "number" ? `${count} MongoDB collection${count === 1 ? "" : "s"}` : "MongoDB collections";
      e.message = `Database ${id} still has ${n}. Delete ${typeof count === "number" && count === 1 ? "it" : "them"} first (exwave postgres collections ${id} lists them), then run this again.`;
    } else if (e instanceof CliError && e.apiError?.code === "mongodb_unavailable") {
      e.message = `MongoDB compatible cannot be turned on right now. Try again later.${e.apiError.request_id ? ` [request ${e.apiError.request_id}]` : ""}`;
    }
    throw e;
  }
  const database = (result.json as { database?: Record<string, unknown> } | undefined)?.database;
  if (values.json) {
    ctx.out.out(JSON.stringify(result.json ?? { ok: true, status: result.status }, null, 2));
    return EXIT.ok;
  }
  const state = (database?.mongodb as { state?: string | null } | undefined)?.state;
  if (result.status === 200) ctx.out.out(`MongoDB compatible is already ${action} for database ${id}.`);
  else ctx.out.out(`MongoDB compatible is turning ${action} for database ${id}${state ? ` (${state})` : ""}. Check with: exwave postgres get ${id}`);
  if (on) ctx.out.out(`Then connect: exwave postgres connect ${id} --mongodb`);
  return EXIT.ok;
}
