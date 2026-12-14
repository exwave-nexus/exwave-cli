import { parseArgs } from "node:util";
import { ApiClient } from "../client.js";
import { loadConfig } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { findOperation, type Operation } from "../operations.js";
import { printJson } from "../output.js";
import { bindRemote } from "../remote.js";
import { objectLines } from "../render.js";

/**
 * `exwave auth providers eos get|set`: a platform's Epic Online Services sign-in settings
 * (GET/PUT /v1/platforms/{platform}/auth-providers/eos, Auth 0.21.0).
 *
 * Hand-written rather than a table entry because PUT replaces the whole setting: `set`
 * reads the current one and changes only what its flags name, and takes --client-id and
 * --deployment-id once per ID.
 *
 * TODO(EXC-347): the bundled spec predates Auth 0.21.0. Until `pnpm spec:sync` brings
 * getEosAuthProvider and updateEosAuthProvider in, the operations below are used. After
 * the sync, add both to HAND_WRITTEN in commands-table.ts (the table test asks for it).
 */

const PATH = "/v1/platforms/{platform}/auth-providers/eos";
const FALLBACK: Record<"get" | "update", Operation> = {
  get: {
    id: "getEosAuthProvider",
    method: "GET",
    path: PATH,
    summary: "Get Epic Online Services sign-in settings",
    pathParams: [{ name: "platform" }],
    query: [],
    headers: [],
    responseTypes: ["application/json"],
  },
  update: {
    id: "updateEosAuthProvider",
    method: "PUT",
    path: PATH,
    summary: "Replace Epic Online Services sign-in settings",
    pathParams: [{ name: "platform" }],
    query: [],
    headers: [],
    body: { required: true, contentTypes: ["application/json"] },
    responseTypes: ["application/json"],
  },
};

const op = (which: "get" | "update"): Operation => findOperation(FALLBACK[which].id) ?? FALLBACK[which];

export interface EosSettings {
  enabled: boolean;
  product_id: string | null;
  client_ids: string[];
  deployment_ids: string[];
}

export const EOS_PROVIDER_HELP = `exwave auth providers eos: Epic Online Services sign-in

  auth providers eos get                    The platform's EOS settings
  auth providers eos set [flags]            Change them (other settings stay as they are)

Flags of set:
  --enabled | --disabled                    Turn EOS sign-in on or off (off keeps the IDs)
  --product-id <id>                         The EOS product ID (Epic Developer Portal → Product Settings)
  --client-id <id>                          A client ID your game uses; once per ID (1-10), replaces the list
  --deployment-id <id>                      A deployment ID that may sign in; once per ID (1-10), replaces the list

Turning on needs a product ID, a client ID and a deployment ID. Changes take up to 60 s
to apply. API keys need managed_auth: read (get) or managed_auth: write (set).

Every command takes --platform <slug|uuid>, --env, --org and --json.`;

/** The settings `set` sends: the current ones with the flags applied. */
export function applyEosFlags(
  current: Partial<EosSettings>,
  flags: { enabled?: boolean; disabled?: boolean; productId?: string; clientIds?: string[]; deploymentIds?: string[] },
): EosSettings {
  if (flags.enabled && flags.disabled) throw new UsageError("Pass --enabled or --disabled, not both.");
  return {
    enabled: flags.enabled ? true : flags.disabled ? false : Boolean(current.enabled),
    product_id: flags.productId ?? current.product_id ?? null,
    client_ids: flags.clientIds ?? current.client_ids ?? [],
    deployment_ids: flags.deploymentIds ?? current.deployment_ids ?? [],
  };
}

function print(ctx: Context, settings: unknown, json: boolean): void {
  if (json) return printJson(ctx.out, settings);
  for (const line of objectLines((settings ?? {}) as Record<string, unknown>)) ctx.out.out(line);
}

export async function eosProvider(ctx: Context, argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        enabled: { type: "boolean" },
        disabled: { type: "boolean" },
        "product-id": { type: "string" },
        "client-id": { type: "string", multiple: true },
        "deployment-id": { type: "string", multiple: true },
        platform: { type: "string" },
        env: { type: "string" },
        org: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(`${(e as Error).message} See: exwave auth providers eos --help`);
  }
  const { values: v, positionals } = parsed;
  const [sub, ...extra] = positionals;
  if (v.help || !sub) {
    ctx.out.out(EOS_PROVIDER_HELP);
    return EXIT.ok;
  }
  if (sub !== "get" && sub !== "set") throw new UsageError(`Unknown command "auth providers eos ${sub}". See: exwave auth providers eos --help`);
  if (extra.length > 0) throw new UsageError(`Unexpected argument ${extra[0]}.`);
  const setFlags = v.enabled || v.disabled || v["product-id"] !== undefined || v["client-id"] || v["deployment-id"];
  if (sub === "get" && setFlags) throw new UsageError("get takes no settings flags; use: exwave auth providers eos set …");
  if (sub === "set" && !setFlags) throw new UsageError("Nothing to change. Pass --enabled, --disabled, --product-id, --client-id or --deployment-id.");

  const config = loadConfig(ctx.cwd, ctx.env, { platform: v.platform });
  await bindRemote(ctx, config, { platform: v.platform, env: v.env, org: v.org }, undefined);
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  const path = { platform: config.platform! };
  const json = Boolean(v.json || ctx.out.json);

  const current = await client.json<Partial<EosSettings>>(op("get"), { path });
  if (sub === "get") {
    print(ctx, current, json);
    return EXIT.ok;
  }
  const body = applyEosFlags(current ?? {}, {
    enabled: v.enabled,
    disabled: v.disabled,
    productId: v["product-id"],
    clientIds: v["client-id"],
    deploymentIds: v["deployment-id"],
  });
  const saved = await client.json<unknown>(op("update"), { path, body });
  print(ctx, saved ?? body, json);
  if (!json) ctx.out.err("Saved. Sign-ins use the new settings within 60 s.");
  return EXIT.ok;
}
