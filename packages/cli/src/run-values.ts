import { ApiClient } from "./client.js";
import type { Config, RunValue } from "./config.js";
import { DEFAULT_AUTH_MOCK_PORT, DEFAULT_FUNCTIONS_PORT } from "./constants.js";
import type { Context } from "./context.js";
import { CliError, EXIT } from "./errors.js";
import { checkAuthMock, checkFunctionsServe } from "./local-check.js";
import type { Connection } from "./nexus.js";

/** A variable `[run]` names, with its value in the chosen environment. */
export interface Variable {
  name: string;
  value: string;
}

/** The app role's URL of the environment's database. The bound config says which environment. */
export async function databaseUrl(ctx: Context, config: Config): Promise<string> {
  const client = new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  const path = { platform: config.platform! };
  const { services } = await client.json<{ services: { postgresql: { database_id: string | null } } }>("platforms.services.get", { path }, "Reading the database");
  const id = services.postgresql.database_id;
  if (!id) throw new CliError(`${config.bound?.label ?? config.game} has no database yet. Create one in Nexus, or with: exwave api postgres create`, EXIT.notFound);
  const { connection } = await client.json<{ connection: { url: string } }>("platforms.postgresql.connection", { path: { ...path, database_id: id }, body: { role: "app" } }, "Reading the database's URL");
  return connection.url;
}

/** What `exwave auth serve` prints and `exwave functions serve` answers, for the same environment. */
function localConnection(platformId: string): Connection {
  const key = Buffer.from(`1|http://localhost:${DEFAULT_AUTH_MOCK_PORT}|${platformId}`).toString("base64url");
  return { publishableKey: `exw_pk_${key}`, functionsUrl: `http://localhost:${DEFAULT_FUNCTIONS_PORT}/${platformId}` };
}

/** Reads only the values `[run]` asks for. */
export async function runValues(ctx: Context, config: Config, run: Record<string, RunValue>, local: boolean): Promise<Variable[]> {
  const wanted = new Set(Object.values(run));
  const { bound, platform } = config;
  if (!bound?.account && (!local || wanted.has("database_url"))) throw new CliError("You are not logged in. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  const values: Partial<Record<RunValue, string>> = {};
  const readConnection = async () => {
    if (!wanted.has("publishable_key") && !wanted.has("functions_url")) return;
    const c = local ? localConnection(platform!) : await bound!.account!.api.connection(platform!);
    values.publishable_key = c.publishableKey;
    values.functions_url = c.functionsUrl;
  };
  const readDatabase = async () => {
    if (wanted.has("database_url")) values.database_url = await databaseUrl(ctx, config);
  };
  const checkServers = async () => {
    if (!local) return;
    const warnings = await Promise.all([
      wanted.has("publishable_key") ? checkAuthMock(ctx.fetch, DEFAULT_AUTH_MOCK_PORT, platform!, config.envName) : undefined,
      wanted.has("functions_url") ? checkFunctionsServe(ctx.fetch, DEFAULT_FUNCTIONS_PORT, platform!, config.envName) : undefined,
    ]);
    for (const w of warnings) if (w) ctx.out.err(`Warning: ${w}`);
  };
  await Promise.all([readConnection(), readDatabase(), checkServers()]);
  return Object.entries(run).map(([name, kind]) => ({ name, value: values[kind]! }));
}
