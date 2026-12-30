import { type ParseArgsConfig, parseArgs } from "node:util";
import { ApiClient } from "../client.js";
import { loadConfig } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { operation } from "../operations.js";
import { printJson } from "../output.js";
import { sayTarget } from "./target.js";
import { bindRemote } from "../remote.js";
import { objectLines } from "../render.js";

/**
 * `exwave api auth providers steam|meta get|set`: a platform's Steam and Meta Quest sign-in
 * settings (GET/PUT /v1/platforms/{platform}/auth-providers/steam|meta).
 *
 * Hand-written like the EOS ones: PUT replaces the whole setting, so `set` reads the current
 * one and changes only what its flags name. The studio's secrets are write-only and come from
 * stdin only, so that they never land in shell history or a process list.
 */

export interface SteamSettings {
  enabled: boolean;
  app_ids: string[];
  key_kind: string | null;
}

export interface MetaSettings {
  enabled: boolean;
  apps: { app_id: string }[];
}

const COMMON_HELP = `Changes take up to 60 s to apply. API keys need managed_auth: read (get) or
managed_auth: write (set).

Every command takes --game <slug>, --env, --org and --json.`;

export const STEAM_PROVIDER_HELP = `exwave api auth providers steam: Steam sign-in

  auth providers steam get                  The platform's Steam settings, without the key
  auth providers steam set [flags]          Change them (other settings stay as they are)

Flags of set:
  --enabled | --disabled                    Turn Steam sign-in on or off (off keeps the settings)
  --app-id <id>                             A Steam app ID; once per ID (1-10), replaces the list
  --key-kind <publisher|personal>           publisher: created in Steamworks. personal: created at steamcommunity.com/dev/apikey
  --key-stdin                               Read the Steam Web API key from stdin and store it

Turning on needs an app ID, a key kind and a stored key. The key can't be read back.
${COMMON_HELP}`;

export const META_PROVIDER_HELP = `exwave api auth providers meta: Meta Quest sign-in

  auth providers meta get                   The platform's Meta Quest settings, without the app secrets
  auth providers meta set [flags]           Change them (other settings stay as they are)

Flags of set:
  --enabled | --disabled                    Turn Meta Quest sign-in on or off (off keeps the settings)
  --secret-for <app id>                     Read this app's secret from stdin and store it; adds the app when it is new
  --app-id <id>                             The apps to keep; once per ID (1-10), replaces the list. An app left out loses its secret

Turning on needs an app, and the secret of every app. Secrets can't be read back.
${COMMON_HELP}`;

type Flags = Record<string, string | boolean | string[] | undefined>;

function enabledAfter(current: boolean | undefined, flags: Flags): boolean {
  if (flags.enabled && flags.disabled) throw new UsageError("Pass --enabled or --disabled, not both.");
  if (flags.enabled) return true;
  return flags.disabled ? false : Boolean(current);
}

/** The PUT body: the current settings with the flags applied, and the key when there is a new one. */
export function steamBody(current: Partial<SteamSettings>, flags: Flags, readSecret: () => string): Record<string, unknown> {
  const enabled = enabledAfter(current.enabled, flags);
  const appIds = (flags["app-id"] as string[] | undefined) ?? current.app_ids ?? [];
  const keyKind = (flags["key-kind"] as string | undefined) ?? current.key_kind ?? undefined;
  // Nothing stored and nothing named but --disabled: there is no app to send.
  if (!enabled && appIds.length === 0 && !flags["key-stdin"] && !flags["key-kind"]) return { enabled };
  if (appIds.length === 0) throw new UsageError("Pass --app-id: Steam sign-in needs at least one app ID.");
  if (keyKind !== "publisher" && keyKind !== "personal") throw new UsageError("Pass --key-kind publisher or --key-kind personal.");
  return { enabled, app_ids: appIds, key_kind: keyKind, ...(flags["key-stdin"] ? { key: readSecret() } : {}) };
}

/** As steamBody, with one app's secret from stdin. */
export function metaBody(current: Partial<MetaSettings>, flags: Flags, readSecret: () => string): Record<string, unknown> {
  const enabled = enabledAfter(current.enabled, flags);
  const secretFor = flags["secret-for"] as string | undefined;
  const appIds = [...((flags["app-id"] as string[] | undefined) ?? (current.apps ?? []).map((app) => app.app_id))];
  if (secretFor && !appIds.includes(secretFor)) appIds.push(secretFor);
  if (!enabled && appIds.length === 0) return { enabled };
  if (appIds.length === 0) throw new UsageError("Pass --secret-for <app id>: Meta Quest sign-in needs at least one app.");
  const secret = secretFor ? readSecret() : undefined;
  return { enabled, apps: appIds.map((id) => (id === secretFor ? { app_id: id, app_secret: secret } : { app_id: id })) };
}

interface Provider {
  name: "steam" | "meta";
  help: string;
  /** The flags that change something, besides --enabled and --disabled. */
  flags: NonNullable<ParseArgsConfig["options"]>;
  get: string;
  update: string;
  body(current: Record<string, unknown>, flags: Flags, readSecret: () => string): Record<string, unknown>;
}

const STEAM: Provider = {
  name: "steam",
  help: STEAM_PROVIDER_HELP,
  flags: { "app-id": { type: "string", multiple: true }, "key-kind": { type: "string" }, "key-stdin": { type: "boolean" } },
  get: "getSteamAuthProvider",
  update: "updateSteamAuthProvider",
  body: steamBody,
};

const META: Provider = {
  name: "meta",
  help: META_PROVIDER_HELP,
  flags: { "app-id": { type: "string", multiple: true }, "secret-for": { type: "string" } },
  get: "getMetaAuthProvider",
  update: "updateMetaAuthProvider",
  body: metaBody,
};

function print(ctx: Context, settings: unknown, json: boolean): void {
  if (json) return printJson(ctx.out, settings);
  for (const line of objectLines((settings ?? {}) as Record<string, unknown>)) ctx.out.out(line);
}

async function run(ctx: Context, provider: Provider, argv: string[]): Promise<number> {
  const command = `auth providers ${provider.name}`;
  const see = `See: exwave api ${command} --help`;
  let flags: Flags;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        ...provider.flags,
        enabled: { type: "boolean" },
        disabled: { type: "boolean" },
        platform: { type: "string" },
        env: { type: "string" },
        org: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    flags = parsed.values as Flags;
    positionals = parsed.positionals;
  } catch (e) {
    throw new UsageError(`${(e as Error).message} ${see}`);
  }
  const [sub, ...extra] = positionals;
  if (flags.help || !sub) {
    ctx.out.out(provider.help);
    return EXIT.ok;
  }
  if (sub !== "get" && sub !== "set") throw new UsageError(`Unknown command "${command} ${sub}". ${see}`);
  if (extra.length > 0) throw new UsageError(`Unexpected argument ${extra[0]}.`);
  const changes = ["enabled", "disabled", ...Object.keys(provider.flags)].some((name) => flags[name] !== undefined);
  if (sub === "get" && changes) throw new UsageError(`get takes no settings flags; use: exwave api ${command} set …`);
  if (sub === "set" && !changes) throw new UsageError(`Nothing to change. ${see}`);

  const remote = { platform: flags.platform as string, env: flags.env as string, org: flags.org as string };
  const config = loadConfig(ctx.cwd, ctx.env, { platform: remote.platform, envName: remote.env });
  await bindRemote(ctx, config, remote, { changes: sub === "set" });
  if (sub === "set") sayTarget(ctx, config);
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  const path = { platform: config.platform! };
  const json = Boolean(flags.json || ctx.out.json);

  const current = (await client.json<Record<string, unknown>>(operation(provider.get), { path })) ?? {};
  if (sub === "get") {
    print(ctx, current, json);
    return EXIT.ok;
  }
  const readSecret = () => {
    const secret = ctx.readStdin?.().trim();
    if (!secret) throw new UsageError("Nothing on stdin. Pipe the secret in, for example from your password manager.");
    return secret;
  };
  const saved = await client.json<unknown>(operation(provider.update), { path, body: provider.body(current, flags, readSecret) });
  print(ctx, saved, json);
  if (!json) ctx.out.err("Saved. Sign-ins use the new settings within 60 s.");
  return EXIT.ok;
}

export const steamProvider = (ctx: Context, argv: string[]) => run(ctx, STEAM, argv);
export const metaProvider = (ctx: Context, argv: string[]) => run(ctx, META, argv);
