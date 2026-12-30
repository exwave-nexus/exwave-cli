import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CliError, EXIT } from "../errors.js";
import type { Repo } from "./repo.js";
import type { LockHistory } from "./store.js";

export const DEFAULT_LOCK = "exwave-assets.lock";
const HEADER = "# The version of this game's files that goes with this code. Commit it with your code.\n# exwave assets push and pull write it.";

export interface Lock {
  game: string;
  version: number;
}

/**
 * Reads the versions the lock file names for this game: one, or two after a Git merge left both
 * sides in it, this branch's first. None without the file, for another game, or when an
 * older CLI wrote it (a list of files).
 */
export function readLock(file: string, game: string): number[] {
  return existsSync(file) ? parseLock(readFileSync(file, "utf8"), game, file) : [];
}

function parseLock(content: string, game: string, file: string): number[] {
  // With merge.conflictStyle = diff3, Git also shows what both sides had before.
  const text = content.replace(/^\|{7}[\s\S]*?(?=^={7})/gm, "");
  const games = new Set([...text.matchAll(/^game = "([^"\n]+)"\s*$/gm)].map((m) => m[1]!));
  if (games.size > 1) throw new CliError(`${file} names two games. Keep the lines of one of them.`, EXIT.conflict);
  if (!games.has(game)) return [];
  const versions = [...new Set([...text.matchAll(/^version = ([1-9]\d{0,14})\s*$/gm)].map((m) => Number(m[1])))];
  if (versions.length > 2) throw new CliError(`${file} names ${versions.length} versions. Keep the line of one of them.`, EXIT.conflict);
  return versions;
}

/** Git's conflict in the lock file: the version both sides started from (0 for none, undefined when Git doesn't know any more), and each side's. */
export interface LockConflict {
  base?: number;
  ours: number;
  theirs: number;
}

/** What the lock file names for this game: one version, or both sides of a conflict. */
export function lockState(file: string, game: string, repo: Repo | undefined): { version?: number; conflict?: LockConflict } {
  const [version, other] = readLock(file, game);
  if (version === undefined || other === undefined) return { version };
  const [base, ours, theirs] = repo?.stages(file).map((text) => numberIn(text, game, file)) ?? [];
  if (ours === undefined || theirs === undefined) return { conflict: { ours: version, theirs: other } };
  return { conflict: { base: base ?? 0, ours, theirs } };
}

/** What Git says about the number. The steps of a conflict are those of its two sides. */
export function lockHistory(file: string, game: string, repo: Repo): LockHistory {
  const { version, conflict } = lockState(file, game, repo);
  const { base, ours, theirs } = conflict ?? {};
  const changes = conflict ? [[base, ours], [base, theirs]] : repo.changes(file).map((sides) => sides.map((text) => numberIn(text, game, file)));
  const steps = changes.flatMap(([from, to]) => (from && to && from !== to ? [{ from, to }] : []));
  return { ...(version === undefined ? {} : { version }), steps };
}

/** One version, or undefined for a text that names none or that nobody could use. */
function numberIn(text: string | undefined, game: string, file: string): number | undefined {
  try {
    const found = parseLock(text ?? "", game, file);
    return found.length === 1 ? found[0] : undefined;
  } catch {
    return undefined;
  }
}

/** False when it already says the same. */
export function writeLock(file: string, lock: Lock): boolean {
  const text = `${HEADER}\ngame = ${JSON.stringify(lock.game)}\nversion = ${lock.version}\n`;
  if (existsSync(file) && readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return false;
  writeFileSync(file, text);
  return true;
}
