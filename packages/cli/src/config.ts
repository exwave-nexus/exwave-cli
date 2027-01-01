import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse, TomlError } from "smol-toml";
import { DEFAULT_API_URL, DEFAULT_FUNCTIONS_INVOKE_URL, UUID, VARIABLE_NAME } from "./constants.js";
import type { Account } from "./accounts.js";
import { CliError, EXIT } from "./errors.js";
import { readProjectEnv } from "./project.js";

export const PROJECT_FILE = "exwave.toml";
/** The old project file: no longer read, but found so the CLI can say what to do. */
export const OLD_PROJECT_FILE = "exwave.json";

/**
 * The sections that are settings of the game. Only Exwave knows what goes in them, so the
 * CLI sends them as written.
 */
export const SETTINGS_SECTIONS = ["database", "player_groups", "player_files", "logs", "sign_in", "variables"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/**
 * `exwave.toml`, committed at the game's root. Never holds keys. Every section is
 * optional; a section means "this game uses that", which deploy and status read.
 */
export interface ProjectFile extends Partial<Record<SettingsSection, Record<string, unknown>>> {
  /** The game's slug (or UUID) in Exwave. */
  game?: string;
  engine?: string;
  functions?: { folder?: string };
  /** `folder`: paths start inside it. `folders`: paths start at the project's root. Tags go to the service as written. */
  assets?: { folder?: string; folders?: string[]; manifest?: string; tags?: Record<string, unknown> };
  /** Who may download the files of each tag. Goes to the service as written. */
  access?: Record<string, unknown>;
  server?: { build?: string; dockerfile?: string; fleet?: string };
  /** The variables of `exwave run`: a name, and which value of the chosen environment it gets. */
  run?: Record<string, RunValue>;
  /** What is different in one environment. A section of settings has only the keys that differ. */
  envs?: Record<string, ProjectEnv>;
}

export interface ProjectEnv extends Partial<Record<SettingsSection, Record<string, unknown>>> {
  game?: string;
  access?: Record<string, unknown>;
  server?: { fleet?: string };
}

/** What `[run]` can give an app. */
export const RUN_VALUES = ["publishable_key", "functions_url", "database_url"] as const;
export type RunValue = (typeof RUN_VALUES)[number];

export const ENGINES = ["unity", "unreal", "godot", "other"] as const;

/** The keys each table allows, for the unknown-key check. What is in an "open" table is checked by Exwave, not here. */
const SETTINGS_SHAPE = Object.fromEntries(SETTINGS_SECTIONS.map((name) => [name, "open" as const]));
const SHAPE: Record<string, Record<string, "string" | "strings" | "table" | "open">> = {
  "": { game: "string", engine: "string", functions: "table", assets: "table", access: "open", server: "table", ...SETTINGS_SHAPE, run: "open", envs: "table" },
  functions: { folder: "string" },
  assets: { folder: "string", folders: "strings", manifest: "string", tags: "open" },
  server: { build: "string", dockerfile: "string", fleet: "string" },
  env: { game: "string", access: "open", server: "table", ...SETTINGS_SHAPE },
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
  for (const [name, value] of Object.entries(project.run ?? {})) {
    if (!VARIABLE_NAME.test(name)) throw new CliError(`${file}: "${name}" in [run] cannot be a variable's name: use capital letters, digits and _.`, EXIT.usage);
    if (!RUN_VALUES.includes(value)) throw new CliError(`${file}: run.${name} must be one of ${RUN_VALUES.map((v) => `"${v}"`).join(", ")}. [run] holds no other values: set those in your own .env file.`, EXIT.usage);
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
  /** Where the game came from: `--game`, EXWAVE_GAME, `[envs.<name>].game`, or the top-level `game`. */
  gameFrom: GameSource | undefined;
  /** The environment somebody chose, before bindRemote looks it up. */
  choice: EnvironmentChoice | undefined;
  /** The environment's name: the chosen one, then the one bindRemote found. */
  envName: string | undefined;
  /** What bindRemote found. */
  bound?: Bound;
  apiKey: string | undefined;
  logsApiKey: string | undefined;
  /** https://api.exwave.net, or EXWAVE_API_URL. */
  apiUrl: string;
  invokeUrl: string;
}

export type GameSource = "flag" | "variable" | "envs" | "project";

export interface EnvironmentChoice {
  name: string;
  from: "--env" | "EXWAVE_ENV" | "exwave use";
}

export interface Bound {
  /** The game's ID and slug as far as they are known. */
  game: { id: string; slug: string; name: string };
  /** The game's or environment's own slug, for addresses in Nexus. */
  slug: string;
  /** What to call it in messages: "boss-rush, environment dev". */
  label: string;
  account?: Account;
}

/**
 * The game for this command: `--game` (or `--platform`), EXWAVE_GAME (or EXWAVE_PLATFORM),
 * then `[envs.<name>].game` for the chosen environment, then the top-level `game`.
 */
export function gameFor(project: ProjectFile | undefined, env: NodeJS.ProcessEnv, flags: { platform?: string }, envName?: string): { game: string; from: GameSource } | undefined {
  if (flags.platform) return { game: flags.platform, from: "flag" };
  const variable = env.EXWAVE_GAME || env.EXWAVE_PLATFORM;
  if (variable) return { game: variable, from: "variable" };
  const own = envName ? project?.envs?.[envName]?.game : undefined;
  if (own) return { game: own, from: "envs" };
  return project?.game ? { game: project.game, from: "project" } : undefined;
}

/** `--env`, then EXWAVE_ENV, then `exwave use`, which is about this folder's own game only. */
function environmentChoice(root: string, project: ProjectFile | undefined, env: NodeJS.ProcessEnv, flags: { platform?: string; envName?: string }): EnvironmentChoice | undefined {
  if (flags.envName) return { name: flags.envName, from: "--env" };
  if (env.EXWAVE_ENV) return { name: env.EXWAVE_ENV, from: "EXWAVE_ENV" };
  const named = flags.platform || env.EXWAVE_GAME || env.EXWAVE_PLATFORM;
  if (named && (UUID.test(named) || named !== project?.game)) return undefined;
  const saved = readProjectEnv(root)?.value.environment;
  return saved ? { name: saved, from: "exwave use" } : undefined;
}

/**
 * Credentials come only from the environment (EXWAVE_API_KEY) or exwave login, so they
 * never land in the repository.
 */
export function loadConfig(cwd: string, env: NodeJS.ProcessEnv, flags: { platform?: string; envName?: string } = {}): Config {
  const home = findProjectRoot(cwd);
  const root = home ?? resolve(cwd);
  const project = home ? readProjectFile(home) : undefined;
  const trim = (u: string) => u.replace(/\/+$/, "");
  const choice = environmentChoice(root, project, env, flags);
  const found = gameFor(project, env, flags, choice?.name);
  return {
    root,
    project,
    functionsDir: join(root, project?.functions?.folder ?? "functions"),
    platform: found?.game,
    game: found?.game,
    gameFrom: found?.from,
    choice,
    envName: choice?.name,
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
