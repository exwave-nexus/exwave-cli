import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_FUNCTIONS_API_URL, DEFAULT_FUNCTIONS_INVOKE_URL, DEFAULT_LOGS_URL } from "./constants.js";
import { CliError } from "./errors.js";

export const PROJECT_FILE = "exwave.json";

/** `exwave.json`, committed with the project. Never holds credentials. */
export interface ProjectFile {
  /** Platform the functions deploy to (UUID or slug). Optional: an env can name it. */
  platform?: string;
  /** Folder holding one sub-folder per function. Default `functions`. */
  functionsDir?: string;
}

export interface Config {
  root: string;
  functionsDir: string;
  platform: string | undefined;
  apiKey: string | undefined;
  logsApiKey: string | undefined;
  functionsApiUrl: string;
  invokeUrl: string;
  logsUrl: string;
}

export function findProjectRoot(from: string): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, PROJECT_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function readProjectFile(root: string): ProjectFile {
  const path = join(root, PROJECT_FILE);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ProjectFile;
  } catch (err) {
    throw new CliError(`Could not read ${path}: ${(err as Error).message}`);
  }
}

/**
 * Credentials come only from the environment (EXWAVE_API_KEY), so they never land in
 * the repository. The platform can come from `--platform`, EXWAVE_PLATFORM or exwave.json.
 */
export function loadConfig(cwd: string, env: NodeJS.ProcessEnv, flags: { platform?: string } = {}): Config {
  const root = findProjectRoot(cwd) ?? resolve(cwd);
  const project = existsSync(join(root, PROJECT_FILE)) ? readProjectFile(root) : {};
  const trim = (u: string) => u.replace(/\/+$/, "");
  return {
    root,
    functionsDir: join(root, project.functionsDir ?? "functions"),
    platform: flags.platform || env.EXWAVE_PLATFORM || project.platform || undefined,
    apiKey: env.EXWAVE_API_KEY,
    logsApiKey: env.EXWAVE_LOGS_API_KEY ?? env.EXWAVE_API_KEY,
    functionsApiUrl: trim(env.EXWAVE_FUNCTIONS_API_URL ?? DEFAULT_FUNCTIONS_API_URL),
    invokeUrl: trim(env.EXWAVE_FUNCTIONS_URL ?? DEFAULT_FUNCTIONS_INVOKE_URL),
    logsUrl: trim(env.EXWAVE_LOGS_URL ?? DEFAULT_LOGS_URL),
  };
}

export function requireRemote(config: Config, keyKind: "functions" | "logs" = "functions"): {
  platform: string;
  apiKey: string;
} {
  const apiKey = keyKind === "logs" ? config.logsApiKey : config.apiKey;
  if (!apiKey) {
    const perm = keyKind === "logs" ? "logs: read" : "functions: write";
    throw new CliError(
      `No API key. Run exwave login, or create an organization API key with "${perm}" in Nexus and export EXWAVE_API_KEY=exn_…`,
    );
  }
  if (!config.platform) {
    throw new CliError(
      `No platform. Pass --platform <slug or uuid>, export EXWAVE_PLATFORM, or set "platform" in ${PROJECT_FILE}.`,
    );
  }
  return { platform: config.platform, apiKey };
}
