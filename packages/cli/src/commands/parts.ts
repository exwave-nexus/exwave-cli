import { existsSync } from "node:fs";
import { type Config, type ProjectFile, SETTINGS_SECTIONS } from "../config.js";
import { listLocalFunctions } from "./bundle.js";

export const PARTS = ["settings", "functions", "assets", "server"] as const;
export type Part = (typeof PARTS)[number];

/** Also true when only some environments have settings: the chosen one may not be known yet. */
export function hasSettings(project: ProjectFile | undefined): boolean {
  return [project, ...Object.values(project?.envs ?? {})].some((part) => SETTINGS_SECTIONS.some((name) => part?.[name]));
}

/** What a deploy without a part's name deploys: what exwave.toml declares, and a functions folder that is there. */
export function declaredParts(config: Config): Part[] {
  const { project } = config;
  const declared: Part[] = [];
  if (hasSettings(project)) declared.push("settings");
  if (project?.functions || (!project && existsSync(config.functionsDir)) || listLocalFunctions(config).length > 0) declared.push("functions");
  if (project?.assets) declared.push("assets");
  if (project?.server) declared.push("server");
  return declared;
}
