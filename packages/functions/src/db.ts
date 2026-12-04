import postgres from "postgres";
import { createEnv, type EnvSource } from "./env.js";
import { MissingEnvError } from "./errors.js";

export type Sql = postgres.Sql;

let shared: Sql | undefined;

export interface DatabaseOptions {
  env?: EnvSource;
  /** Extra postgres.js options. */
  options?: postgres.Options<Record<string, postgres.PostgresType>>;
}

/**
 * Your platform's Exwave PostgreSQL database, through the `app` role (read and write
 * rows, no schema changes). One connection pool per isolate, reused across calls.
 *
 * ```ts
 * import { database } from "@exwave-nexus/functions/db";
 * const sql = database();
 * const [row] = await sql`select coins from wallets where player_id = ${player.id}`;
 * ```
 *
 * A sleeping database takes a few seconds to wake, and every call is limited to 3 s
 * of wall clock, so the first call after a long idle may time out.
 */
export function database(opts: DatabaseOptions = {}): Sql {
  if (shared && !opts.env) return shared;
  const url = createEnv(opts.env).get("EXWAVE_DATABASE_URL");
  if (!url) {
    throw new MissingEnvError(
      "EXWAVE_DATABASE_URL",
      "This platform has no Exwave PostgreSQL database. Create one in Nexus, then redeploy.",
    );
  }
  const sql = postgres(url, { max: 3, idle_timeout: 20, connect_timeout: 3, prepare: false, ...opts.options });
  if (!opts.env) shared = sql;
  return sql;
}
