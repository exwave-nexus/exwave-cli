import { CliError } from "./errors.js";

export type Fetch = typeof fetch;

/** Reads Exwave's error bodies: `{error, message}` or `{error: {code, message}}`. */
export async function errorFromResponse(res: Response, what: string): Promise<CliError> {
  let code = `http_${res.status}`;
  let message = res.statusText;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string") {
      code = body.error;
      if (typeof body.message === "string") message = body.message;
    } else if (body.error && typeof body.error === "object") {
      const e = body.error as { code?: unknown; message?: unknown };
      if (typeof e.code === "string") code = e.code;
      if (typeof e.message === "string") message = e.message;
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
        : retry
          ? ` Retry in ${retry} s.`
          : "";
  return new CliError(`${what} failed (${res.status} ${code}): ${message}${hint}`);
}

export function authHeaders(apiKey: string, platform: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    "x-exwave-platform": platform,
    "user-agent": "exwave-cli",
  };
}
