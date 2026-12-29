import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CliError, EXIT } from "../errors.js";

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

export function parseLock(content: string, game: string, file: string): number[] {
  // With merge.conflictStyle = diff3, Git also shows what both sides had before.
  const text = content.replace(/^\|{7}[\s\S]*?(?=^={7})/gm, "");
  const games = new Set([...text.matchAll(/^game = "([^"\n]+)"\s*$/gm)].map((m) => m[1]!));
  if (games.size > 1) throw new CliError(`${file} names two games. Keep the lines of one of them.`, EXIT.conflict);
  if (!games.has(game)) return [];
  const versions = [...new Set([...text.matchAll(/^version = ([1-9]\d{0,14})\s*$/gm)].map((m) => Number(m[1])))];
  if (versions.length > 2) throw new CliError(`${file} names ${versions.length} versions. Keep the line of one of them.`, EXIT.conflict);
  return versions;
}

/** False when it already says the same. */
export function writeLock(file: string, lock: Lock): boolean {
  const text = `${HEADER}\ngame = ${JSON.stringify(lock.game)}\nversion = ${lock.version}\n`;
  if (existsSync(file) && readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return false;
  writeFileSync(file, text);
  return true;
}
