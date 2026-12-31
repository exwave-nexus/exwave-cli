import { existsSync } from "node:fs";
import type { Config } from "../config.js";
import { listLocalFunctions } from "./bundle.js";

export const PARTS = ["functions", "assets", "server"] as const;
export type Part = (typeof PARTS)[number];

/** What a deploy without a part's name deploys: what exwave.toml declares, and a functions folder that is there. */
export function declaredParts(config: Config): Part[] {
  const { project } = config;
  const declared: Part[] = [];
  if (project?.functions || (!project && existsSync(config.functionsDir)) || listLocalFunctions(config).length > 0) declared.push("functions");
  if (project?.assets) declared.push("assets");
  if (project?.server) declared.push("server");
  return declared;
}
