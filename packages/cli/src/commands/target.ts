import type { Config } from "../config.js";
import type { Context } from "../context.js";
import { ui } from "../ui/print.js";

export interface TaskFlags {
  platform?: string;
  env?: string;
  org?: string;
}

/** "boss-rush, environment dev": what a command acts on, for its first line. */
export function targetName(config: Config): string {
  return config.bound?.label ?? config.game ?? config.platform ?? "?";
}

/** The first line of a command that changes something. */
export function sayTarget(ctx: Context, config: Config): void {
  ui(ctx.out).info(targetName(config));
}
