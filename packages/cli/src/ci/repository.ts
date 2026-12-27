import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { git } from "../git.js";

/** A folder or file in the repository, from its top, with forward slashes. "." is the top. */
export type RepoPath = string;

export interface Repository {
  /** The folder that holds .git, with symbolic links resolved. */
  top: string;
  /** "owner/name" on GitHub, or undefined when no remote is on github.com. */
  github: string | undefined;
}

export const REPOSITORY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*)\/[A-Za-z0-9._-]+$/;

/** "owner/name" from a GitHub remote's URL (HTTPS, SSH or git@), or undefined for another host. */
export function githubName(url: string): string | undefined {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:\/?)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m && REPOSITORY_NAME.test(m[1]!) ? m[1] : undefined;
}

/** The Git repository around `cwd`, or undefined outside one. */
export function findRepository(cwd: string): Repository | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return undefined;
  const remotes = (git(cwd, ["remote"]) ?? "").split("\n").filter(Boolean);
  // origin first: the others are often forks or mirrors.
  remotes.sort((a, b) => Number(b === "origin") - Number(a === "origin"));
  let github: string | undefined;
  for (const r of remotes) {
    github = githubName(git(cwd, ["remote", "get-url", r]) ?? "");
    if (github) break;
  }
  return { top: realpathSync(top), github };
}

/** The repository's main branch: what origin says, else main or master, else the current branch. */
export function mainBranch(top: string): string {
  const head = git(top, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head?.startsWith("origin/")) return head.slice("origin/".length);
  for (const b of ["main", "master"]) {
    if (git(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]) || git(top, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`])) return b;
  }
  return git(top, ["symbolic-ref", "--short", "HEAD"]) || "main";
}

export function validBranch(top: string, name: string): boolean {
  return git(top, ["check-ref-format", "--branch", name]) === name;
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

/** An absolute path as a RepoPath, or undefined when it is outside the repository. */
export function toRepoPath(top: string, path: string): RepoPath | undefined {
  const rel = relative(top, existsSync(path) ? realpathSync(path) : path).split("\\").join("/");
  if (rel === "") return ".";
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
}

/**
 * A folder as a person types it: from the top of the repository, or else from the
 * current folder (what a shell completes). Undefined when there is no such folder.
 */
export function folderInRepo(top: string, cwd: string, typed: string): RepoPath | undefined {
  for (const base of [top, cwd]) {
    const path = resolve(base, typed);
    const found = isDir(path) ? toRepoPath(top, path) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** `from` and each folder above it, up to the top of the repository. */
function upwards(from: RepoPath): RepoPath[] {
  const dirs = [from];
  while (dirs.at(-1) !== ".") dirs.push(posix.dirname(dirs.at(-1)!));
  return dirs;
}

/** The closest of `names` in `from` or a folder above it. In one folder, the first name wins. */
export function closestFile(top: string, from: RepoPath, names: string[]): RepoPath | undefined {
  for (const dir of upwards(from)) {
    for (const name of names) if (existsSync(join(top, dir, name))) return posix.join(dir, name);
  }
  return undefined;
}

/** The functions folder to suggest: exwave.toml's, else one named "functions" that holds functions. */
export function suggestFunctionsFolder(top: string, projectRoot: string, declared: string | undefined): RepoPath | undefined {
  const own = join(projectRoot, declared ?? "functions");
  if (declared || isDir(own)) return toRepoPath(top, own);
  const files = (git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) ?? "").split("\0");
  const found = new Set<string>();
  for (const f of files) {
    const m = /^((?:.*\/)?functions)\/[^/]+\/index\.ts$/.exec(f);
    if (m) found.add(m[1]!);
  }
  return [...found].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
}

/** The folder for the commands: the closest one with a package.json, else the top. */
export function suggestDirectory(top: string, functions: RepoPath): RepoPath {
  const file = closestFile(top, functions, ["package.json"]);
  return file ? posix.dirname(file) : ".";
}

const LOCK_FILES: Record<string, string> = {
  "bun.lock": "bun install --frozen-lockfile",
  "bun.lockb": "bun install --frozen-lockfile",
  "pnpm-lock.yaml": "pnpm install --frozen-lockfile",
  "package-lock.json": "npm ci",
  "npm-shrinkwrap.json": "npm ci",
};

/** The install command for a folder, from the closest lock file. "" without a package.json. */
export function suggestInstall(top: string, directory: RepoPath): string {
  const manifest = join(top, directory, "package.json");
  if (!existsSync(manifest)) return "";
  const lock = closestFile(top, directory, Object.keys(LOCK_FILES));
  if (lock) return LOCK_FILES[posix.basename(lock)]!;
  try {
    const manager = (JSON.parse(readFileSync(manifest, "utf8")) as { packageManager?: unknown }).packageManager;
    const name = typeof manager === "string" ? manager.split("@")[0] : undefined;
    if (name === "bun" || name === "pnpm") return `${name} install`;
  } catch {
    // An unreadable package.json: npm says what is wrong with it.
  }
  return "npm install";
}

/** The files outside the functions folder that change what a build gives. */
export function buildFiles(top: string, functions: RepoPath, directory: RepoPath): RepoPath[] {
  const files = [
    existsSync(join(top, directory, "package.json")) ? posix.join(directory, "package.json") : undefined,
    closestFile(top, functions, ["deno.json", "deno.jsonc"]),
    closestFile(top, functions, ["deno.lock"]),
    closestFile(top, directory, Object.keys(LOCK_FILES)),
  ];
  return files.filter((f): f is string => f !== undefined);
}

/** Files buildFiles can name: a list of paths with other files in it was edited by hand. */
export const BUILD_FILE_NAMES = ["package.json", "deno.json", "deno.jsonc", "deno.lock", ...Object.keys(LOCK_FILES)];

/** Where the workflow files are, in a repository. */
export const workflowsDir = (top: string) => join(top, ".github", "workflows");

