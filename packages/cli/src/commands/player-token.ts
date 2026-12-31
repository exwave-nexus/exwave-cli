import { loadConfig } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import { errorFromResponse, unreachable } from "../http.js";
import { printJson } from "../output.js";
import { bindRemote } from "../remote.js";
import { objectLines } from "../render.js";

/**
 * Sends a player's proof (an EOS ID token, a Steam ticket, a Meta user proof) to Exwave Auth's
 * player endpoint, as a game does, and prints the player access token it answers. The endpoint
 * is not part of the developer API, and no API key is sent: the proof is the credential.
 */

export interface Exchange {
  provider: "eos" | "steam" | "meta";
  /** The provider's name in messages: "EOS token exchange failed". */
  label: string;
  flags: { platform?: string; env?: string; org?: string; json?: boolean };
  body: Record<string, string>;
  /** What to do about an error code, if there is something to say. */
  hint(code: string): string | undefined;
  /** How a game gets the next token. */
  renewal: string;
}

interface TokenAnswer {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  player?: Record<string, unknown>;
}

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

export async function exchangeForPlayerToken(ctx: Context, exchange: Exchange): Promise<number> {
  const { flags, label } = exchange;

  // The endpoint takes the platform's UUID. One that was passed is used as is (no login
  // needed); everything else is looked up like in other commands.
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  const exact = config.platform && UUID.test(config.platform) && config.gameFrom !== "project" && !config.choice;
  if (!exact) {
    await bindRemote(ctx, config, flags);
  }
  const platformId = config.platform!.toLowerCase();

  const url = `${ctx.authOrigin}/orbit/v1/platforms/${platformId}/players/external/${exchange.provider}`;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "exwave-cli" },
      body: JSON.stringify(exchange.body),
    });
  } catch (e) {
    throw unreachable(`${label} token exchange`, url, e);
  }
  if (!res.ok) {
    const err = await errorFromResponse(res, `${label} token exchange`);
    const hint = exchange.hint(err.apiError?.code ?? "");
    if (!hint) throw err;
    const out = new CliError(`${err.message}\n${hint}`, err.exitCode);
    out.apiError = err.apiError;
    throw out;
  }

  const answer = (await res.json()) as TokenAnswer;
  const claims = decodeJwtClaims(answer.access_token ?? "");
  if (ctx.out.json || flags.json) {
    printJson(ctx.out, { ...answer, claims });
    return EXIT.ok;
  }
  ctx.out.out(`Player access token (${answer.token_type ?? "Bearer"}, expires in ${answer.expires_in ?? "?"} s):`);
  ctx.out.out(answer.access_token);
  ctx.out.out("");
  if (answer.player) {
    ctx.out.out("Player:");
    for (const line of objectLines(answer.player, "  ")) ctx.out.out(line);
  }
  if (claims) {
    ctx.out.out("Claims (decoded, not verified):");
    for (const line of objectLines(claims, "  ")) ctx.out.out(line);
  }
  ctx.out.err(exchange.renewal);
  return EXIT.ok;
}
