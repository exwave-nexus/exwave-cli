import { CliError, EXIT, exitCodeForStatus } from "./errors.js";

export type Fetch = typeof fetch;

/** Reads Exwave's error bodies: `{error: {code, message, request_id}}`, or the older `{error, message}`. */
export async function errorFromResponse(res: Response, what: string): Promise<CliError> {
  let code = `http_${res.status}`;
  let message = res.statusText;
  let requestId = res.headers.get("x-request-id") ?? undefined;
  let details: unknown;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string") {
      code = body.error;
      if (typeof body.message === "string") message = body.message;
    } else if (body.error && typeof body.error === "object") {
      const e = body.error as { code?: unknown; message?: unknown; request_id?: unknown; details?: unknown };
      if (typeof e.code === "string") code = e.code;
      if (typeof e.message === "string") message = e.message;
      if (typeof e.request_id === "string") requestId = e.request_id;
      details = e.details;
    }
  } catch {
    // Not JSON: keep the status text.
  }
  const retry = res.headers.get("retry-after");
  const hint =
    code === "permission_denied"
      ? " Check the API key's permissions in Nexus."
      : code === "platform_forbidden"
        ? " The API key's organization does not own this platform."
        : code === "mongodb_not_enabled"
          ? " Turn it on with: exwave api postgres mongodb on <database_id>"
          : code === "github_not_connected"
          ? " Connect this repository first: exwave functions ci setup"
          : code === "github_deploys_paused"
          ? " Automatic deploys are paused since a rollback. To start them again: exwave functions ci resume"
          : retry
          ? ` Retry in ${retry} s.`
          : "";
  // Some services send only a code ({"error":"invalid_request"}) and HTTP/2 has no status text.
  const text = `${message ? `: ${message}` : "."}${hint}${requestId ? ` [request ${requestId}]` : ""}`;
  // The same words wherever MongoDB compatible is asked for (postgres create --mongodb, postgres mongodb on).
  const full =
    code === "mongodb_unavailable"
      ? `MongoDB compatible cannot be turned on right now. Try again later.${requestId ? ` [request ${requestId}]` : ""}`
      : `${what} failed (${res.status} ${code})${text}`;
  const err = new CliError(full, exitCodeForStatus(res.status));
  err.apiError = { code, message, request_id: requestId, details, status: res.status };
  return err;
}

/** A network failure, as a CliError with exit code 9. */
export function unreachable(what: string, url: string, e: unknown): CliError {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    // keep the URL
  }
  return new CliError(`${what} failed: could not reach ${origin} (${(e as Error).message}).`, EXIT.unavailable);
}

export function authHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    "user-agent": "exwave-cli",
  };
}
