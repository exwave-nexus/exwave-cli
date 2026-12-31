import type { Economy } from "./economy.js";

/** The player who called the function, as the Exwave router verified their player access token (PAT). */
export interface Player {
  /** How they signed in and their id, e.g. `managed:<user id>`. Stable per player: use it as your key. */
  id: string;
  /** How the player signed in (the PAT's `auth_method`), e.g. `managed` or `trusted`. */
  method: string;
  /** The platform the PAT was issued for. Always the platform running this function. */
  platformId: string;
  /** True for anonymous (dev) players. */
  anonymous: boolean;
  /** Every claim of the verified PAT. */
  claims: Record<string, unknown>;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogAttributes = Record<string, string | number | boolean | null | undefined>;

/** Structured logs, shown in Exwave Logs with `source=function` and this function's name. */
export interface Logger {
  debug(message: string, attributes?: LogAttributes): void;
  info(message: string, attributes?: LogAttributes): void;
  warn(message: string, attributes?: LogAttributes): void;
  error(message: string, attributes?: LogAttributes): void;
  /** A logger that adds these attributes to every line. */
  with(attributes: LogAttributes): Logger;
}

/** Read-only view of the function's environment: your platform's secrets and Exwave's reserved variables. */
export interface Env {
  /** The value, or `undefined` when it isn't set. */
  get(key: string): string | undefined;
  /** The value, or throws `MissingEnvError` naming the key. */
  require(key: string): string;
}

export interface Context {
  /** The verified player, or `null` when the request carried no player access token. */
  player: Player | null;
  /** The verified player, or throws `UnauthorizedError` (answered as 401) when there is none. */
  requirePlayer(): Player;
  /** Coins, items and trades. It needs no API key. */
  economy: Economy;
  log: Logger;
  env: Env;
  platformId: string;
  functionName: string;
  deploymentId: string;
  /** Also returned to the caller as `x-request-id`. Quote it in support requests. */
  requestId: string;
}

export type Handler = (request: Request, ctx: Context) => Response | Promise<Response>;
