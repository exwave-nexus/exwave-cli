import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT } from "../errors.js";

export const DEFAULT_LOCK = "exwave-assets.lock";
const HEADER = "# Exwave assets: commit this file. It names the version of the asset files that goes with this code.";

/** The version's files as this computer last had them. Never committed. */
export const listFile = (root: string) => join(root, ".exwave", "assets", "files.list");

export interface Lock {
  game: string;
  version: number;
}

/**
 * Reads the lock file. After a merge, both sides can be in it: every version builds on the
 * one before it, so the highest number has both sides' files. Undefined without the file,
 * or when an older CLI wrote it (a list of files).
 */
export function readLock(file: string): Lock | undefined {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  const versions = [...text.matchAll(/^version = ([1-9]\d{0,14})\s*$/gm)].map((m) => Number(m[1]));
  const games = new Set([...text.matchAll(/^game = "([^"\n]+)"\s*$/gm)].map((m) => m[1]!));
  if (games.size > 1) throw new CliError(`${file} names two games. Keep the lines of one of them.`, EXIT.conflict);
  const [game] = games;
  return game && versions.length > 0 ? { game, version: Math.max(...versions) } : undefined;
}

/** False when it already says the same. */
export function writeLock(file: string, lock: Lock): boolean {
  const text = `${HEADER}\ngame = ${JSON.stringify(lock.game)}\nversion = ${lock.version}\n`;
  if (existsSync(file) && readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return false;
  writeFileSync(file, text);
  return true;
}
