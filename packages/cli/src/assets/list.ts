import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT } from "../errors.js";
import { type AssetFile, byPath, pathProblem } from "./manifest.js";
import { type AssetsProject, inFolders, leftOut } from "./project.js";
import type { LocalState } from "./state.js";

/** A file of an assets folder on this disk. */
export interface DiskFile extends AssetFile {
  file: string;
}

export interface Scan {
  files: Map<string, DiskFile>;
  /** Symbolic links, which are not followed. */
  links: string[];
}

const isFolder = (path: string) => existsSync(path) && statSync(path).isDirectory();

/** Every file of the assets folders. Only files that changed since the last time are read. */
export async function scan(p: AssetsProject, state: LocalState): Promise<Scan> {
  const found: { path: string; file: string }[] = [];
  const links: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (leftOut(e.name)) continue;
      const path = prefix + e.name;
      const file = join(dir, e.name);
      if (e.isDirectory()) walk(file, `${path}/`);
      // The same name can be spelled in two ways (macOS): lists have the composed one.
      else if (e.isFile()) found.push({ path: path.normalize("NFC"), file });
      else links.push(path);
    }
  };
  for (const folder of p.folders) if (isFolder(join(p.base, folder))) walk(join(p.base, folder), folder ? `${folder}/` : "");
  const files = new Map<string, DiskFile>();
  for (const { path, file } of found) {
    const problem = files.has(path) ? "another file has the same name with other accents" : pathProblem(path);
    if (problem) throw new CliError(`"${path}" cannot be an asset: ${problem}.`, EXIT.usage);
    const { sha256, size } = await state.hash(path, file);
    files.set(path, { path, sha256, size, file });
  }
  state.forgetSeenExcept(new Set(files.keys()));
  return { files, links };
}

const paths = (list: Map<string, AssetFile>, disk: Map<string, DiskFile>) => [...new Set([...list.keys(), ...disk.keys()])].sort();

/** The file as it was here when it last matched the list. A computer without a history starts from the list. */
const syncedOf = (state: LocalState, path: string, listed: AssetFile | undefined) => (state.started ? state.synced(path) : listed?.sha256);

export interface Changes {
  /** The new list. */
  files: AssetFile[];
  added: string[];
  changed: string[];
  removed: string[];
  /** Changed here and in the list, in two different ways: the person must choose. */
  conflicts: string[];
}

/**
 * The list after the person's own changes on this disk. A file that was never downloaded
 * here stays listed, and so does a file that someone else changed in the list while this
 * disk still has the earlier one: only what the person did here counts.
 */
export function listChanges(p: AssetsProject, listed: AssetFile[], disk: Map<string, DiskFile>, state: LocalState): Changes {
  const list = new Map(listed.map((f) => [f.path, f]));
  const c: Changes = { files: [], added: [], changed: [], removed: [], conflicts: [] };
  // A whole folder that is not on this disk was never downloaded, or was deleted to save space.
  const absent = p.folders.filter((f) => !isFolder(join(p.base, f)));
  for (const path of paths(list, disk)) {
    const was = list.get(path);
    const here = disk.get(path);
    const synced = syncedOf(state, path, was);
    if (was && !inFolders(p, path)) {
      c.removed.push(path);
      continue;
    }
    if (!here) {
      const deletedHere = state.started && synced === was!.sha256 && !absent.some((f) => f === "" || path.startsWith(`${f}/`));
      if (deletedHere) c.removed.push(path);
      else c.files.push(was!);
    } else if (!was) {
      if (synced === here.sha256) continue; // Removed from the list by someone else, and unchanged here.
      c.added.push(path);
      c.files.push({ path, sha256: here.sha256, size: here.size });
    } else if (here.sha256 === was.sha256 || here.sha256 === synced) c.files.push(was);
    else {
      if (synced !== was.sha256) c.conflicts.push(path);
      else c.changed.push(path);
      c.files.push({ path, sha256: here.sha256, size: here.size });
    }
  }
  c.files.sort(byPath);
  return c;
}

export interface SyncPlan {
  /** Files to write: missing here, or changed by someone else and not by the person. */
  write: AssetFile[];
  /** Files that left the list and are unchanged here. */
  remove: DiskFile[];
  /** Changed here only: they stay. */
  own: string[];
  /** Changed here and in the list: they stay, and the person must choose. */
  conflicts: string[];
  /** Deleted here: they stay deleted, unless the person asks for them. */
  deleted: AssetFile[];
  /** In the list but outside the assets folders, so never written. */
  outside: string[];
}

export function syncPlan(p: AssetsProject, listed: AssetFile[], disk: Map<string, DiskFile>, state: LocalState): SyncPlan {
  const list = new Map(listed.map((f) => [f.path, f]));
  const plan: SyncPlan = { write: [], remove: [], own: [], conflicts: [], deleted: [], outside: [] };
  for (const path of paths(list, disk)) {
    const want = list.get(path);
    const here = disk.get(path);
    const synced = syncedOf(state, path, want);
    if (want && !inFolders(p, path)) plan.outside.push(path);
    else if (!here) {
      if (state.started && synced === want!.sha256) plan.deleted.push(want!);
      else plan.write.push(want!);
    } else if (!want) {
      if (synced === here.sha256) plan.remove.push(here);
      else if (synced !== undefined) plan.own.push(path);
    } else if (here.sha256 === want.sha256) continue;
    else if (here.sha256 === synced) plan.write.push(want);
    else if (synced === want.sha256) plan.own.push(path);
    else plan.conflicts.push(path);
  }
  return plan;
}

/** Remembers which files match the list now. */
export function markSynced(state: LocalState, listed: AssetFile[], disk: Map<string, DiskFile>): void {
  const list = new Map(listed.map((f) => [f.path, f]));
  for (const f of listed) if (disk.get(f.path)?.sha256 === f.sha256) state.setSynced(f.path, f.sha256);
  for (const path of state.syncedPaths()) if (!list.has(path) && !disk.has(path)) state.setSynced(path, undefined);
  if (!state.started) state.start();
}
