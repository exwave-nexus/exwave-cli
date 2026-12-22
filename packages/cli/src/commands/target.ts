import type { Config } from "../config.js";

export interface TaskFlags {
  platform?: string;
  env?: string;
  org?: string;
}

/** "hollow-reach (env dev)": what a command acts on, for its first line. */
export function targetName(config: Config): string {
  const game = config.game ?? config.platform ?? "?";
  return `${game}${config.envName ? ` (env ${config.envName})` : ""}`;
}
