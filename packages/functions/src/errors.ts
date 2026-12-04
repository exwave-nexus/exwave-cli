/** Throw from a handler to answer with this status and `{ "error": code, "message": message }`. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = "A player access token is required.") {
    super(401, "unauthorized", message);
    this.name = "UnauthorizedError";
  }
}

export class MissingEnvError extends Error {
  readonly key: string;
  constructor(key: string, hint?: string) {
    super(`Environment variable ${key} is not set.${hint ? ` ${hint}` : ""}`);
    this.name = "MissingEnvError";
    this.key = key;
  }
}
