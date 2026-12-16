import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * What the standalone binary (bun build --compile, see scripts/build-binaries.mjs) embeds.
 * The npm package never sets it: there the files sit next to dist/ as before.
 */
export interface Standalone {
  version: string;
  /** Paths relative to the repo ("templates/starter/exwave.json", "runtime/main/index.ts") to their text. */
  files: Record<string, string>;
  /** Loads @napi-rs/keyring's native module for this binary's platform. Throws when the OS can't load it. */
  keyring(): unknown;
}

declare global {
  // eslint-disable-next-line no-var
  var __EXWAVE_STANDALONE__: Standalone | undefined;
}

export function standalone(): Standalone | undefined {
  return globalThis.__EXWAVE_STANDALONE__;
}

function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "exwave", "cache");
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "exwave");
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "exwave");
}

/**
 * Writes the embedded files under `prefix` (e.g. "templates") to a per-version cache folder
 * once, and returns that folder. Docker mounts runtime/main from there, so they must be real files.
 */
export function extractEmbedded(s: Standalone, prefix: string): string {
  const base = join(cacheRoot(), s.version);
  const target = join(base, prefix);
  if (existsSync(join(target, ".complete"))) return target;
  const staging = `${target}.tmp-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  for (const [path, text] of Object.entries(s.files)) {
    if (!path.startsWith(`${prefix}/`)) continue;
    const out = join(staging, path.slice(prefix.length + 1));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
  }
  writeFileSync(join(staging, ".complete"), "");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  try {
    renameSync(staging, target);
  } catch (err) {
    // Another exwave process finished first: use its copy.
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(join(target, ".complete"))) throw err;
  }
  return target;
}
