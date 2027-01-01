import { appendFileSync } from "node:fs";
import { CliError, EXIT } from "./errors.js";
import type { Fetch } from "./http.js";

/** Who the signed message is for: Exwave refuses a token made for another service. */
export const GITHUB_TOKEN_AUDIENCE = "https://api.exwave.net";

export const onGitHub = (env: NodeJS.ProcessEnv): boolean => env.GITHUB_ACTIONS === "true";

/** True in a GitHub Actions job that has no Exwave key: it signs in with GitHub's own token. */
export const usesGitHubToken = (env: NodeJS.ProcessEnv, apiKey: string | undefined): boolean => onGitHub(env) && !apiKey;

/**
 * Asks GitHub for the signed message (an OIDC token) that names this repository, branch and
 * run. It lives for a few minutes only, so ask for one right before using it.
 */
export async function githubToken(env: NodeJS.ProcessEnv, fetchImpl: Fetch): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    throw new CliError(
      'This workflow may not sign in to Exwave. Add "id-token: write" under "permissions:" in the workflow file (exwave ci setup writes it), or set EXWAVE_API_KEY.',
      EXIT.auth,
    );
  }
  const target = new URL(url);
  target.searchParams.set("audience", GITHUB_TOKEN_AUDIENCE);
  let value: unknown;
  let why: string;
  try {
    const res = await fetchImpl(target.href, { headers: { authorization: `Bearer ${bearer}`, accept: "application/json" } });
    why = `it answered ${res.status}`;
    if (res.ok) value = ((await res.json()) as { value?: unknown }).value;
  } catch (e) {
    why = (e as Error).message;
  }
  if (typeof value !== "string" || !value) {
    throw new CliError(`GitHub gave no sign-in token (${why}). Start the workflow again.`, EXIT.unavailable);
  }
  // Keeps the token out of the logs, whatever prints it later.
  if (onGitHub(env)) process.stderr.write(`::add-mask::${value}\n`);
  return value;
}

/** GitHub's token for many calls: a new one every two minutes, well before it stops working. */
export function githubTokens(env: NodeJS.ProcessEnv, fetchImpl: Fetch, now = Date.now): () => Promise<string> {
  let last: { at: number; token: Promise<string> } | undefined;
  return () => {
    if (!last || now() - last.at > 120_000) {
      const token = githubToken(env, fetchImpl);
      last = { at: now(), token };
      token.catch(() => (last = undefined));
    }
    return last.token;
  };
}

/** A warning on the page of the GitHub run (an annotation), or a plain line elsewhere. */
export function warningLine(env: NodeJS.ProcessEnv, message: string): string {
  return onGitHub(env) ? annotation("warning", message) : `Warning: ${message}`;
}

/** A line that GitHub also shows on the page of the run. */
export const annotation = (kind: "notice" | "warning" | "error", message: string): string =>
  `::${kind} title=Exwave::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;

/** Adds Markdown to the summary of the GitHub run. Does nothing elsewhere. */
export function runSummary(env: NodeJS.ProcessEnv, markdown: string): void {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  } catch {
    // The log has the same facts.
  }
}
