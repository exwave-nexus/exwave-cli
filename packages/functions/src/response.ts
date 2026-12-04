import { HttpError } from "./errors.js";

/** A JSON response. */
export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { ...init, headers });
}

/** A JSON error in Exwave's shape: `{ "error": code, "message": message }`. */
export function errorResponse(status: number, code: string, message: string): Response {
  return json({ error: code, message }, { status });
}

export function toErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) return errorResponse(err.status, err.code, err.message);
  return errorResponse(500, "internal_error", "The function threw an error. See its logs.");
}
