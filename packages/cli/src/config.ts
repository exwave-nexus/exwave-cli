import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse, TomlError } from "smol-toml";
import { DEFAULT_API_URL, DEFAULT_FUNCTIONS_INVOKE_URL } from "./constants.js";
import { CliError, EXIT } from "./errors.js";
import { readProjectEnv } from "./project.js";

export const PROJECT_FILE = "exwave.toml";
/** The old project file: no longer read, but found so the CLI can say what to do. */
export const OLD_PROJECT_FILE = "exwave.json";

/**
 * `exwave.toml`, committed at the game's root. Never holds keys. Every section is
 * optional; a section means "this game uses that", which deploy and status read.
 */
export interface ProjectFile {
  /** The game's slug (or UUID) in Exwave. */
  game?: string;
  engine?: string;
  functions?: { folder?: string };
  /** `folder`: paths start inside it. `folders`: paths start at the project's root. Tags go to the service as written. */
  assets?: { folder?: string; folders?: string[]; manifest?: string; tags?: Record<string, unknown> };
  /** Who may download the files of each tag. Goes to the service as written. */
  access?: Record<string, unknown>;
  server?: { build?: string; dockerfile?: string; fleet?: string };
  /** Per-env overrides: only the game, the access rules and the server fleet may differ. */
  envs?: Record<string, { game?: string; access?: Record<string, unknown>; server?: { fleet?: string } }>;
}

export const ENGINES = ["unity", "unreal", "godot", "other"] as const;

/** The keys each table allows, for the unknown-key check. What is in an "open" table is checked by Exwave, not here. */
const SHAPE: Record<string, Record<string, "string" | "strings" | "table" | "open">> = {
  "": { game: "string", engine: "string", functions: "table", assets: "table", access: "open", server: "table", envs: "table" },
  functions: { folder: "string" },
  assets: { folder: "string", folders: "strings", manifest: "string", tags: "open" },
  server: { build: "string", dockerfile: "string", fleet: "string" },
  env: { game: "string", access: "open", server: "table" },
  "env.server": { fleet: "string" },
};

const isTable = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

function check(value: unknown, shape: string, path: string, file: string): void {
  if (!isTable(value)) {
    throw new CliError(`${file}: ${path || "the file"} must be a table.`, EXIT.usage);
  }
  for (const [key, v] of Object.entries(value as object)) {
    const where = path ? `${path}.${key}` : key;
    if (shape === "envs") {
      check(v, "env", where, file);
      continue;
    }
    const kind = SHAPE[shape]?.[key];
    if (!kind) throw new CliError(`${file}: unknown key "${where}". Allowed here: ${Object.keys(SHAPE[shape] ?? {}).join(", ")}.`, EXIT.usage);
    if (kind === "string" && typeof v !== "string") throw new CliError(`${file}: "${where}" must be a string.`, EXIT.usage);
    if (kind === "strings" && !(Array.isArray(v) && v.every((x) => typeof x === "string"))) throw new CliError(`${file}: "${where}" must be a list of strings.`, EXIT.usage);
    if (kind === "open" && !isTable(v)) throw new CliError(`${file}: ${where} must be a table.`, EXIT.usage);
    if (kind === "table") check(v, key === "envs" ? "envs" : shape === "env" ? "env.server" : key, where, file);
  }
}

/** Parses and checks an exwave.toml's text. `file` names it in errors. */
export function parseProjectFile(text: string, file = PROJECT_FILE): ProjectFile {
  let data: unknown;
  try {
    data = parse(text);
  } catch (e) {
    const line = e instanceof TomlError ? ` (line ${e.line})` : "";
    throw new CliError(`${file}${line}: ${(e as Error).message.split("\n")[0]}`, EXIT.usage);
  }
  check(data, "", "", file);
  const project = data as ProjectFile;
  if (project.engine && !(ENGINES as readonly string[]).includes(project.engine)) {
    throw new CliError(`${file}: engine must be one of ${ENGINES.join(", ")}, not "${project.engine}".`, EXIT.usage);
  }
  if (project.assets?.folder !== undefined && project.assets.folders !== undefined) {
    throw new CliError(`${file}: [assets] has both folder and folders. Keep one of them.`, EXIT.usage);
  }
  return project;
}

/** Walks up from `from` to the first folder with exwave.toml. Stops on an old exwave.json. */
export function findProjectRoot(from: string): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, PROJECT_FILE))) return dir;
    if (existsSync(join(dir, OLD_PROJECT_FILE))) {
      throw new CliError(
        `${join(dir, OLD_PROJECT_FILE)} is no longer read: the project file is now ${PROJECT_FILE}. Run exwave init in ${dir} to replace it.`,
        EXIT.usage,
      );
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function readProjectFile(root: string): ProjectFile {
  const path = join(root, PROJECT_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new CliError(`Could not read ${path}: ${(err as Error).message}`);
  }
  return parseProjectFile(text, path);
}

export interface Config {
  root: string;
  /** exwave.toml, when the project has one. */
  project: ProjectFile | undefined;
  functionsDir: string;
  /** The game (platform) slug or UUID; its UUID once bindRemote looked it up. */
  platform: string | undefined;
  /** The game as the person named it, for messages. */
  game: string | undefined;
  /** The env known without asking Nexus: --env, EXWAVE_ENV or exwave use. */
  envName: string | undefined;
  apiKey: string | undefined;
  logsApiKey: string | undefined;
  /** https://api.exwave.net, or EXWAVE_API_URL. */
  apiUrl: string;
  invokeUrl: string;
}

/**
 * The game for this command: `--game` (or `--platform`), EXWAVE_GAME (or EXWAVE_PLATFORM),
 * then the env's `[envs.<name>]` section, then the top-level `game`. The env name here is
 * the one known without asking Nexus: `--env`, EXWAVE_ENV or the project's `exwave use`.
 */
export function gameFor(project: ProjectFile | undefined, env: NodeJS.ProcessEnv, flags: { platform?: string }, envName?: string): string | undefined {
  return (
    flags.platform ||
    env.EXWAVE_GAME ||
    env.EXWAVE_PLATFORM ||
    (envName ? project?.envs?.[envName]?.game : undefined) ||
    project?.game ||
    undefined
  );
}

/**
 * Credentials come only from the environment (EXWAVE_API_KEY) or exwave login, so they
 * never land in the repository.
 */
export function loadConfig(cwd: string, env: NodeJS.ProcessEnv, flags: { platform?: string; envName?: string } = {}): Config {
  const found = findProjectRoot(cwd);
  const root = found ?? resolve(cwd);
  const project = found ? readProjectFile(found) : undefined;
  const trim = (u: string) => u.replace(/\/+$/, "");
  const envName = flags.envName || env.EXWAVE_ENV || readProjectEnv(root)?.value.environment;
  const game = gameFor(project, env, flags, envName);
  return {
    root,
    project,
    functionsDir: join(root, project?.functions?.folder ?? "functions"),
    platform: game,
    game,
    envName,
    apiKey: env.EXWAVE_API_KEY,
    logsApiKey: env.EXWAVE_LOGS_API_KEY ?? env.EXWAVE_API_KEY,
    apiUrl: trim(env.EXWAVE_API_URL || DEFAULT_API_URL),
    invokeUrl: trim(env.EXWAVE_FUNCTIONS_URL ?? DEFAULT_FUNCTIONS_INVOKE_URL),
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
      EXIT.auth,
    );
  }
  if (!config.platform) {
    throw new CliError(`No game. Pass --game <slug>, export EXWAVE_GAME, or set game in ${PROJECT_FILE} (exwave init writes it).`, EXIT.usage);
  }
  return { platform: config.platform, apiKey };
}
