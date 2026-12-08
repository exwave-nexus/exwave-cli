import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PROJECT_FILE } from "./config.js";
import { CliError } from "./errors.js";

/**
 * `.exwave/`: per-project state that is never committed. It sits next to exwave.json,
 * or in the current folder when there is none, and holds a `.gitignore` with `*` so it
 * ignores itself without touching the project's own .gitignore. Never holds secrets.
 */
export const EXWAVE_DIR = ".exwave";
export const ENV_FILE = "env.json";

export interface ProjectEnv {
  organization?: string;
  environment: string;
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

/** Walks up from `from` to the first folder with `.exwave/` or exwave.json. */
export function findExwaveHome(from: string): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (isDir(join(dir, EXWAVE_DIR)) || existsSync(join(dir, PROJECT_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Creates `<home>/.exwave/` with its self-ignoring `.gitignore`, and returns its path. */
export function ensureExwaveDir(home: string): string {
  const dir = join(home, EXWAVE_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  return dir;
}

export function readProjectEnv(cwd: string): { path: string; value: ProjectEnv } | undefined {
  const home = findExwaveHome(cwd);
  if (!home) return undefined;
  const path = join(home, EXWAVE_DIR, ENV_FILE);
  if (!existsSync(path)) return undefined;
  let value: ProjectEnv;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as ProjectEnv;
  } catch (e) {
    throw new CliError(`Could not read ${path}: ${(e as Error).message}. Fix it, or run exwave use --clear.`);
  }
  if (typeof value?.environment !== "string" || !value.environment) {
    throw new CliError(`${path} names no environment. Run exwave use <name>, or exwave use --clear.`);
  }
  return { path, value };
}

export function writeProjectEnv(cwd: string, value: ProjectEnv): string {
  const dir = ensureExwaveDir(findExwaveHome(cwd) ?? resolve(cwd));
  const path = join(dir, ENV_FILE);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

export function clearProjectEnv(cwd: string): string | undefined {
  const home = findExwaveHome(cwd);
  if (!home) return undefined;
  const path = join(home, EXWAVE_DIR, ENV_FILE);
  if (!existsSync(path)) return undefined;
  rmSync(path);
  return path;
}
