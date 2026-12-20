import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { errorFromResponse, unreachable } from "../http.js";
import { printJson } from "../output.js";
import { bindRemote } from "../remote.js";
import { objectLines } from "../render.js";

/**
 * `exwave api auth tokens eos`: exchanges an EOS Connect ID token for an Exwave player access
 * token, as a game does. Calls Exwave Auth's player endpoint
 * (POST /orbit/v1/platforms/{platformId}/players/external/eos), which is not part of the
 * developer API, so the command is hand-written. No API key is sent: the ID token is the
 * credential.
 */

export const EOS_TOKEN_HELP = `Usage: exwave api auth tokens eos --id-token <jwt|-> [--platform <slug|uuid>] [--json]

Exchange an Epic Online Services Connect ID token for a player access token, the way a
game does after EOS_Connect_Login and EOS_Connect_CopyIdToken. Use it to check a
platform's EOS settings, or to get a token for testing functions and game servers.

Flags:
  --id-token <jwt>          The EOS Connect ID token; - reads it from stdin (keeps it out of shell history)
  --platform <slug|uuid>    else EXWAVE_PLATFORM, exwave.json, or the env's platform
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

/** The claims of a JWT, without checking its signature; undefined when it is not one. */
export function decodeJwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    return claims && typeof claims === "object" && !Array.isArray(claims) ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The ID token's values the platform's settings must match, for error messages. */
function idTokenFacts(claims: Record<string, unknown> | undefined, code: string): string {
  if (!claims) return "";
  const show = (k: string) => (claims[k] === undefined ? undefined : `${k}=${typeof claims[k] === "string" ? claims[k] : JSON.stringify(claims[k])}`);
  const keys = code === "client_not_allowed" ? ["aud"] : code === "deployment_not_allowed" ? ["pfpid", "pfdid"] : code === "id_token_expired" ? ["exp"] : [];
  const facts = keys.map(show).filter(Boolean);
  return facts.length > 0 ? ` The ID token has ${facts.join(", ")}.` : "";
}

interface EosTokenAnswer {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  player?: { id?: string; product_user_id?: string };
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
  if (idToken === "-") idToken = readFileSync(0, "utf8");
  idToken = idToken?.trim();
  if (!idToken) throw new UsageError("Missing --id-token <jwt> (or --id-token - to read it from stdin). See: exwave api auth tokens eos --help");

  // The endpoint takes the platform's UUID. A UUID is used as is (no login needed);
  // a slug, or no flag, is looked up like other platform commands.
  const config = loadConfig(ctx.cwd, ctx.env, { platform: v.platform });
  if (!(config.platform && UUID.test(config.platform))) {
    await bindRemote(ctx, config, { platform: v.platform, env: v.env, org: v.org }, "publishable_key");
  }
  const platformId = config.platform!.toLowerCase();

  const url = `${ctx.authOrigin}/orbit/v1/platforms/${platformId}/players/external/eos`;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "exwave-cli" },
      body: JSON.stringify({ id_token: idToken }),
    });
  } catch (e) {
    throw unreachable("EOS token exchange", url, e);
  }
  if (!res.ok) {
    const err = await errorFromResponse(res, "EOS token exchange");
    const code = err.apiError?.code ?? "";
    const hint = EOS_ERROR_HINTS[code];
    if (hint) {
      const out = new CliError(`${err.message}\n${hint}${idTokenFacts(decodeJwtClaims(idToken), code)}`, err.exitCode);
      out.apiError = err.apiError;
      throw out;
    }
    throw err;
  }
  const answer = (await res.json()) as EosTokenAnswer;
  const claims = decodeJwtClaims(answer.access_token ?? "");
  if (ctx.out.json || v.json) {
    printJson(ctx.out, { ...answer, claims });
    return EXIT.ok;
  }
  ctx.out.out(`Player access token (${answer.token_type ?? "Bearer"}, expires in ${answer.expires_in ?? "?"} s):`);
  ctx.out.out(answer.access_token);
  ctx.out.out("");
  if (answer.player) {
    ctx.out.out("Player:");
    for (const line of objectLines(answer.player as Record<string, unknown>, "  ")) ctx.out.out(line);
  }
  if (claims) {
    ctx.out.out("Claims (decoded, not verified):");
    for (const line of objectLines(claims, "  ")) ctx.out.out(line);
  }
  ctx.out.err("When it expires, send the EOS ID token again (copy a new one after EOS refreshes the session).");
  return EXIT.ok;
}
