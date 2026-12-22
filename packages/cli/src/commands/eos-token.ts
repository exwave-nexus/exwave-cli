import { parseArgs } from "node:util";
import type { Context } from "../context.js";
import { EXIT, UsageError } from "../errors.js";
import { decodeJwtClaims, exchangeForPlayerToken } from "./player-token.js";

/**
 * `exwave api auth tokens eos`: exchanges an EOS Connect ID token for an Exwave player access
 * token, as a game does. Calls Exwave Auth's player endpoint
 * (POST /orbit/v1/platforms/{platformId}/players/external/eos), which is not part of the
 * developer API, so the command is hand-written. No API key is sent: the ID token is the
 * credential.
 */

export const EOS_TOKEN_HELP = `Usage: exwave api auth tokens eos --id-token <jwt|-> [--game <slug>] [--json]

Exchange an Epic Online Services Connect ID token for a player access token, the way a
game does after EOS_Connect_Login and EOS_Connect_CopyIdToken. Use it to check a
platform's EOS settings, or to get a token for testing functions and game servers.

Flags:
  --id-token <jwt>          The EOS Connect ID token; - reads it from stdin (keeps it out of shell history)
  --game <slug>             else EXWAVE_GAME, exwave.toml, or the env's game
  --json                    print Exwave's JSON answer, with the decoded claims

Calls \${EXWAVE_AUTH_URL:-https://auth-prod.exwave.net}/orbit/v1/platforms/<id>/players/external/eos.
Turn EOS on first: exwave api auth providers eos set --enabled …, or Nexus → platform → Auth.`;

/** One line per error code of the EOS exchange: what to do about it. */
export const EOS_ERROR_HINTS: Record<string, string> = {
  invalid_request: "Send the ID token exactly as EOS_Connect_CopyIdToken returns it (a JWT, three dot-separated parts).",
  eos_not_enabled:
    "Check the platform, then turn EOS on: Nexus → platform → Auth → Sign-in methods → Epic Online Services, or exwave api auth providers eos set --enabled.",
  invalid_token: "Exwave could not verify this as an EOS Connect ID token. Copy a new one with EOS_Connect_CopyIdToken; do not use an Epic Account (Auth interface) token.",
  id_token_expired: "The ID token has expired. Copy a fresh one with EOS_Connect_CopyIdToken and send it again.",
  client_not_allowed: "The token's client ID (aud) is not one of the platform's EOS client IDs. Add it in the platform's EOS settings.",
  deployment_not_allowed:
    "The token's product (pfpid) or deployment (pfdid) does not match the platform's EOS settings. Check the product ID and add the deployment ID.",
  player_locked: "This player is locked on the platform. Unlock them with exwave api auth players unlock, or in Nexus.",
  rate_limited: "Too many sign-ins for this platform or address. Wait for Retry-After, then try again.",
  eos_keys_unavailable: "Exwave could not read Epic's signing keys just now. Try again in a minute.",
};

/** The ID token's values the platform's settings must match, for error messages. */
function idTokenFacts(claims: Record<string, unknown> | undefined, code: string): string {
  if (!claims) return "";
  const show = (k: string) => (claims[k] === undefined ? undefined : `${k}=${typeof claims[k] === "string" ? claims[k] : JSON.stringify(claims[k])}`);
  const keys = code === "client_not_allowed" ? ["aud"] : code === "deployment_not_allowed" ? ["pfpid", "pfdid"] : code === "id_token_expired" ? ["exp"] : [];
  const facts = keys.map(show).filter(Boolean);
  return facts.length > 0 ? ` The ID token has ${facts.join(", ")}.` : "";
}

export async function eosToken(ctx: Context, argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "id-token": { type: "string" },
        platform: { type: "string" },
        env: { type: "string" },
        org: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(`${(e as Error).message} See: exwave api auth tokens eos --help`);
  }
  const v = parsed.values;
  if (v.help) {
    ctx.out.out(EOS_TOKEN_HELP);
    return EXIT.ok;
  }
  let idToken = v["id-token"];
  if (idToken === "-") idToken = ctx.readStdin?.();
  idToken = idToken?.trim();
  if (!idToken) throw new UsageError("Missing --id-token <jwt> (or --id-token - to read it from stdin). See: exwave api auth tokens eos --help");

  return await exchangeForPlayerToken(ctx, {
    provider: "eos",
    label: "EOS",
    flags: v,
    body: { id_token: idToken },
    hint: (code) => {
      const hint = EOS_ERROR_HINTS[code];
      return hint && `${hint}${idTokenFacts(decodeJwtClaims(idToken), code)}`;
    },
    renewal: "When it expires, send the EOS ID token again (copy a new one after EOS refreshes the session).",
  });
}
