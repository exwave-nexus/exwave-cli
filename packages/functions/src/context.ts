import { createEconomy, ECONOMY_PASS_HEADER } from "./economy.js";
import { createEnv, type EnvSource, defaultEnvSource } from "./env.js";
import { UnauthorizedError } from "./errors.js";
import { createLogger, type LogSink } from "./log.js";
import { PLAYER_HEADER, parsePlayerHeader } from "./player.js";
import type { Context } from "./types.js";

export interface ContextOptions {
  env?: EnvSource;
  logSink?: LogSink;
}

/** Builds `ctx` from the headers and environment the Exwave main worker sets. */
export function createContext(request: Request, options: ContextOptions = {}): Context {
  const source = options.env ?? defaultEnvSource;
  const env = createEnv(source);
  const h = request.headers;
  const requestId = h.get("x-exwave-request-id") ?? "";
  const functionName = h.get("x-exwave-function") ?? env.get("EXWAVE_FUNCTION_NAME") ?? "";
  const player = parsePlayerHeader(h.get(PLAYER_HEADER));
  const log = createLogger(requestId ? { request_id: requestId } : {}, options.logSink);
  const platformId = h.get("x-exwave-platform-id") ?? env.get("EXWAVE_PLATFORM_ID") ?? "";
  const pass = h.get(ECONOMY_PASS_HEADER);
  return {
    economy: createEconomy({ pass, platformId, functionName, env: source }),
    player,
    requirePlayer() {
      if (!player) throw new UnauthorizedError();
      return player;
    },
    log,
    env,
    platformId,
    functionName,
    deploymentId: h.get("x-exwave-deployment") ?? env.get("EXWAVE_DEPLOYMENT_ID") ?? "",
    requestId,
  };
}
