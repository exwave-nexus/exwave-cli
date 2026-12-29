import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { ui } from "../ui/print.js";
import type { AssetFile } from "./files.js";
import type { DiskFile } from "./list.js";
import { type AssetsProject, inFolders } from "./project.js";
import type { LocalState } from "./state.js";
import type { Change, Conflict } from "./store.js";

const isFolder = (path: string) => existsSync(path) && statSync(path).isDirectory();

/**
 * What changed on this disk since its last push or pull. Each file goes with the content this
 * computer had before (`was`), so that Exwave can tell when a colleague changed it too.
 */
export function changesHere(p: AssetsProject, disk: Map<string, DiskFile>, state: LocalState): Change {
  const change: Change = { files: [], removed: [] };
  for (const { path, sha256, size } of disk.values()) {
    const was = state.synced(path) ?? null;
    if (was !== sha256) change.files.push({ path, sha256, size, was });
  }
  // A whole folder that is not on this disk was never downloaded, or was deleted to save space.
  const absent = p.folders.filter((f) => !isFolder(join(p.base, f)));
  for (const path of state.syncedPaths()) {
    if (disk.has(path)) continue;
    if (inFolders(p, path) && absent.some((f) => isIn(f, path))) continue;
    change.removed.push({ path, was: state.synced(path)! });
  }
  return change;
}

const isIn = (folder: string, path: string) => folder === "" || path.startsWith(`${folder}/`);
const foldersHere = (p: AssetsProject) => p.folders.filter((f) => isFolder(join(p.base, f)));

/** Nothing to compare with: none of the folders is here, and none ever was. */
export const hasNoFolders = (p: AssetsProject, state: LocalState) => foldersHere(p).length === 0 && state.syncedPaths().length === 0;

/**
 * What a build changed, to put on top of what is live. Without `was`: nobody is there to
 * choose. Folders that are not here stay as they are live, and so does one that is as
 * `pull` left it: the commit's version has it.
 */
export function buildChanges(p: AssetsProject, disk: Map<string, DiskFile>, state: LocalState, complete: boolean): Change {
  const { files, removed } = changesHere(p, disk, state);
  const built = foldersHere(p).filter((f) => [...files, ...removed].some(({ path }) => isIn(f, path)) || ![...disk.keys()].some((path) => isIn(f, path)));
  if (complete && built.length > 0) return completeFolders(p, disk, built);
  return { files: files.map(({ path, sha256, size }) => ({ path, sha256, size })), removed: complete ? [] : removed.map(({ path }) => ({ path })) };
}

/** `--complete`: these folders are exactly what they should be, as on a build machine. */
export function completeFolders(p: AssetsProject, disk: Map<string, DiskFile>, here = foldersHere(p)): Change {
  if (here.length === 0) throw new CliError(`None of the assets folders is on this computer: ${p.folders.map((f) => f || p.single).join(", ")}.`, EXIT.usage);
  // A build that failed leaves an empty folder: that must not empty the game's.
  const empty = here.filter((f) => ![...disk.keys()].some((path) => isIn(f, path)));
  if (empty.length > 0) throw new CliError(`${empty.map((f) => f || p.single).join(", ")} is empty, so --complete would remove all its files from the game. Nothing was sent.`, EXIT.usage);
  return { files: [...disk.values()].filter(({ path }) => here.some((f) => isIn(f, path))).map(({ path, sha256, size }) => ({ path, sha256, size })), removed: [], replace: here.map((f) => f || ".") };
}

/** A push on its way: what it changes, and the files where the person took the colleague's side. */
export interface Outgoing {
  change: Change;
  theirs: Map<string, AssetFile | null>;
}

const who = (c: Conflict) => c.author || "Someone else";
const sentence = (c: Conflict) => `${who(c)} ${c.change} ${c.path} in version ${c.version}`;

function keepMine({ change }: Outgoing, c: Conflict): void {
  const was = c.now?.sha256 ?? null;
  change.files = change.files.filter((f) => f.path !== c.path);
  change.removed = change.removed.filter((f) => f.path !== c.path);
  if (c.yours) change.files.push({ path: c.path, sha256: c.yours.sha256, size: c.yours.size, was });
  else change.removed.push({ path: c.path, was });
}

function takeTheirs(o: Outgoing, c: Conflict): void {
  // A merged version would bring the other side again: say which one counts.
  if (o.change.merge !== undefined) keepMine(o, { ...c, yours: c.now });
  else {
    o.change.files = o.change.files.filter((f) => f.path !== c.path);
    o.change.removed = o.change.removed.filter((f) => f.path !== c.path);
  }
  o.theirs.set(c.path, c.now && { path: c.path, sha256: c.now.sha256, size: c.now.size });
}

/**
 * Runs a request that carries the changes. When a colleague changed the same files, asks
 * which side to keep and runs it again. Without someone to ask, it stops: nothing was made.
 */
export async function settled<T>(ctx: Context, o: Outgoing, opts: { force?: boolean; ask: boolean; advice?: () => Promise<string> }, work: () => Promise<T>): Promise<T> {
  let all: ((c: Conflict) => void) | undefined = opts.force ? (c) => keepMine(o, c) : undefined;
  for (;;) {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof CliError) || e.apiError?.code !== "files_changed") throw e;
      const { conflicts, conflict_count } = e.apiError.details as { conflicts: Conflict[]; conflict_count: number };
      const more = conflict_count > 3 ? `, and ${conflict_count - 3} more` : "";
      const some = `${conflicts.slice(0, 3).map(sentence).join(", ")}${more}`;
      if (opts.advice) {
        throw new CliError(
          `Nothing was deployed: this commit changes ${conflict_count === 1 ? "a file" : "files"} that somebody else made live. ${some}. ${await opts.advice()}`,
          EXIT.conflict,
        );
      }
      if (!all && (!ctx.prompt || !opts.ask)) {
        throw new CliError(
          `Nothing was sent: you and a colleague changed the same ${conflict_count === 1 ? "file" : "files"}. ${some}. Run exwave assets push in a terminal to choose, or keep yours with exwave assets push --force. On a build machine, pass --complete.`,
          EXIT.conflict,
        );
      }
      if (!all && conflicts.length > 1) {
        const u = ui(ctx.out);
        u.warn(`${conflict_count} files changed here and in Exwave:`);
        for (const c of conflicts.slice(0, 10)) u.line(`  ${sentence(c)}`);
        if (conflict_count > 10) u.line(`  and ${conflict_count - 10} more`);
        const answer = await ctx.prompt!.select("Which ones do you want?", [{ label: "Keep all of mine" }, { label: "Take all of theirs", hint: "replaces the files here" }, { label: "Choose for each file" }]);
        if (answer < 2) all = (c) => (answer === 0 ? keepMine : takeTheirs)(o, c);
      }
      for (const c of conflicts) {
        if (all) all(c);
        else {
          const theirs = c.now ? { label: "Take theirs", hint: "replaces the file here" } : { label: "Remove it", hint: "deletes the file here" };
          const answer = await ctx.prompt!.select(`${sentence(c)}, and you changed it too. Which one do you want?`, [{ label: "Keep mine" }, theirs]);
          (answer === 0 ? keepMine : takeTheirs)(o, c);
        }
      }
    }
  }
}

/** Remembers what was sent as what this computer has. */
export function markSent(state: LocalState, change: Change, disk: Map<string, DiskFile>): void {
  for (const f of change.files) if (disk.get(f.path)?.sha256 === f.sha256) state.setSynced(f.path, f.sha256);
  for (const f of change.removed) if (!disk.has(f.path)) state.setSynced(f.path, undefined);
  if (change.replace) for (const path of state.syncedPaths()) if (!disk.has(path)) state.setSynced(path, undefined);
}

export function assertFlags(flags: { force?: boolean; complete?: boolean }): void {
  if (flags.force && flags.complete) throw new UsageError("Pass --force or --complete, not both.");
}
