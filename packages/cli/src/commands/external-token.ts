import { parseArgs } from "node:util";
import type { Context } from "../context.js";
import { EXIT, UsageError } from "../errors.js";
import { exchangeForPlayerToken } from "./player-token.js";

/**
 * `exwave api auth tokens steam|meta`: exchanges a Steam ticket or a Meta user proof for an
 * Exwave player access token, as a game does (see player-token.ts).
 */

const COMMON_FLAGS = `  --game <slug>             else EXWAVE_GAME, exwave.toml, or the env's game
  --json                    print Exwave's JSON answer, with the decoded claims`;

export const STEAM_TOKEN_HELP = `Usage: exwave api auth tokens steam --app-id <id> --ticket <hex|-> [--game <slug>] [--json]

Exchange a Steam ticket for a player access token, the way a game does after
ISteamUser::GetAuthTicketForWebApi("exwave"). Use it to check a platform's Steam settings,
or to get a token for testing functions and game servers.

Flags:
  --app-id <id>             The Steam app the ticket is for
  --ticket <hex>            The ticket in hexadecimal; - reads it from stdin (keeps it out of shell history)
${COMMON_FLAGS}

Turn Steam on first: exwave api auth providers steam set --enabled …, or Nexus → platform → Auth.`;

export const META_TOKEN_HELP = `Usage: exwave api auth tokens meta --app-id <id> --user-id <id> --nonce <nonce|-> [--game <slug>] [--json]

Exchange a Meta user proof for a player access token, the way a game does after
Users.GetLoggedInUser and Users.GetUserProof. Use it to check a platform's Meta Quest
settings, or to get a token for testing functions and game servers.

Flags:
  --app-id <id>             The Meta app the proof is for
  --user-id <id>            The player's user ID in that app
  --nonce <nonce>           The user proof; - reads it from stdin (keeps it out of shell history)
${COMMON_FLAGS}

Turn Meta Quest on first: exwave api auth providers meta set --enabled …, or Nexus → platform → Auth.`;

const LOCKED = "This player is locked on the platform. Unlock them with exwave api auth players unlock, or in Nexus.";
const LIMITED = "Too many sign-ins for this platform or address. Wait for Retry-After, then try again.";

/** One line per error code: what to do about it. */
export const STEAM_ERROR_HINTS: Record<string, string> = {
  invalid_request: "Send the app ID as a number, and the ticket's bytes in hexadecimal.",
  steam_not_enabled: "Check the platform, then turn Steam on: exwave api auth providers steam set --enabled, or Nexus → platform → Auth → Sign-in methods.",
  app_not_allowed: "This app ID is not in the platform's Steam settings. Add it with exwave api auth providers steam set --app-id.",
  invalid_ticket: 'Steam refused the ticket. Get a new one with GetAuthTicketForWebApi("exwave"): the identity must be exactly "exwave", and the ticket for this app ID.',
  player_banned: "Steam reports a VAC or publisher ban for this player in this game.",
  steam_key_rejected: "Steam refused the platform's Web API key. Check that it still exists and that the key kind is right, then store it again.",
  steam_unavailable: "Steam could not check the ticket just now. Try again in a minute.",
  player_locked: LOCKED,
  rate_limited: LIMITED,
};

export const META_ERROR_HINTS: Record<string, string> = {
  invalid_request: "Send the app ID and the user ID as numbers, and the proof exactly as GetUserProof returns it.",
  meta_not_enabled: "Check the platform, then turn Meta Quest on: exwave api auth providers meta set --enabled, or Nexus → platform → Auth → Sign-in methods.",
  app_not_allowed: "This app ID is not in the platform's Meta Quest settings. Add it with exwave api auth providers meta set --secret-for.",
  invalid_proof: "Meta refused the proof. Get a new one with GetUserProof, for this app and this user.",
  meta_user_id_unavailable: "The app can't read user IDs. Request the User ID feature under Data Use Checkup in the Meta developer dashboard.",
  meta_secret_rejected: "Meta refused the app secret. Copy it again from the Meta developer dashboard and store it with exwave api auth providers meta set --secret-for.",
  meta_unavailable: "Meta could not check the proof just now. Try again in a minute.",
  player_locked: LOCKED,
  rate_limited: LIMITED,
};

const options = {
  "app-id": { type: "string" },
  platform: { type: "string" },
  env: { type: "string" },
  org: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** A flag's value, from stdin when it is `-`. */
function proof(ctx: Context, value: string | undefined): string | undefined {
  return (value === "-" ? ctx.readStdin?.() : value)?.trim() || undefined;
}

function usage(error: unknown, provider: string): UsageError {
  return new UsageError(`${(error as Error).message} See: exwave api auth tokens ${provider} --help`);
}

export async function steamToken(ctx: Context, argv: string[]): Promise<number> {
  let v;
  try {
    v = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { ...options, ticket: { type: "string" } } }).values;
  } catch (e) {
    throw usage(e, "steam");
  }
  if (v.help) {
    ctx.out.out(STEAM_TOKEN_HELP);
    return EXIT.ok;
  }
  const appId = v["app-id"];
  const ticket = proof(ctx, v.ticket);
  if (!appId || !ticket) throw usage(new Error("Pass --app-id and --ticket."), "steam");
  return await exchangeForPlayerToken(ctx, {
    provider: "steam",
    label: "Steam",
    flags: v,
    body: { app_id: appId, ticket },
    hint: (code) => STEAM_ERROR_HINTS[code],
    renewal: "When it expires, get a new Steam ticket and send that one.",
  });
}

export async function metaToken(ctx: Context, argv: string[]): Promise<number> {
  let v;
  try {
    v = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { ...options, "user-id": { type: "string" }, nonce: { type: "string" } },
    }).values;
  } catch (e) {
    throw usage(e, "meta");
  }
  if (v.help) {
    ctx.out.out(META_TOKEN_HELP);
    return EXIT.ok;
  }
  const appId = v["app-id"];
  const userId = v["user-id"];
  const nonce = proof(ctx, v.nonce);
  if (!appId || !userId || !nonce) throw usage(new Error("Pass --app-id, --user-id and --nonce."), "meta");
  return await exchangeForPlayerToken(ctx, {
    provider: "meta",
    label: "Meta",
    flags: v,
    body: { app_id: appId, user_id: userId, nonce },
    hint: (code) => META_ERROR_HINTS[code],
    renewal: "When it expires, get a new user proof and send that one.",
  });
}
