/**
 * Exit codes, stable for scripts (README, "Exit codes"):
 *
 * 0 success · 1 other error · 2 usage (unknown command, bad flag) · 3 not signed in or
 * key refused (401) · 4 permission denied (403) · 5 not found (404) · 6 conflict
 * (409, 412) · 7 request refused as invalid (400, 413, 415, 422) · 8 rate limited (429)
 * · 9 Exwave unavailable (5xx, network).
 */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  auth: 3,
  forbidden: 4,
  notFound: 5,
  conflict: 6,
  invalid: 7,
  rateLimited: 8,
  unavailable: 9,
} as const;

export function exitCodeForStatus(status: number): number {
  if (status === 401) return EXIT.auth;
  if (status === 403) return EXIT.forbidden;
  if (status === 404) return EXIT.notFound;
  if (status === 409 || status === 412) return EXIT.conflict;
  if (status === 429) return EXIT.rateLimited;
  if (status >= 500) return EXIT.unavailable;
  if (status >= 400) return EXIT.invalid;
  return EXIT.error;
}

/** An error meant for the person at the terminal: printed without a stack trace. */
export class CliError extends Error {
  readonly exitCode: number;
  /** The API's error body (`{error: {code, message, request_id}}`), printed as is with --json. */
  apiError?: { code: string; message: string; request_id?: string; details?: unknown; status?: number };
  /** How many seconds to wait, when the API said so. */
  retryAfter?: number;
  constructor(message: string, exitCode: number = EXIT.error) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** A mistake in the command line itself (exit code 2). */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, EXIT.usage);
    this.name = "UsageError";
  }
}
