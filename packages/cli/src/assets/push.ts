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
 * What a build made, to put on top of what is live. Folders that are not here stay as they
 * are, and so does one that is as `pull` left it: the project's version has it.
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
  o.change.files = o.change.files.filter((f) => f.path !== c.path);
  o.change.removed = o.change.removed.filter((f) => f.path !== c.path);
  o.theirs.set(c.path, c.now && { path: c.path, sha256: c.now.sha256, size: c.now.size });
}

/** What the two sides of a file are called, and what each choice does. */
export interface Sides {
  question: (c: Conflict) => string;
  all: [string, string];
  one: (c: Conflict) => [string, string];
  /** For the request, when nobody is there to ask. */
  stop: (some: string, count: number) => string;
  pick: [(o: Outgoing, c: Conflict) => void, (o: Outgoing, c: Conflict) => void];
}

/** The files on this computer, and a colleague's. */
export const HERE: Sides = {
  question: (c) => `${sentence(c)}, and you changed it too. Which one do you want?`,
  all: ["Keep all of mine", "Take all of theirs (replaces the files here)"],
  one: (c) => ["Keep mine", c.now ? "Take theirs (replaces the file here)" : "Remove it (deletes the file here)"],
  stop: (some, n) => `Nothing was sent: you and a colleague changed the same ${n === 1 ? "file" : "files"}. ${some}. Run exwave assets push in a terminal to choose, or keep yours with exwave assets push --force. On a build machine, pass --complete.`,
  pick: [keepMine, takeTheirs],
};

/** Two versions in Exwave: `now` is in the one it builds on, `yours` in the other. Nothing changes on this disk. */
export const versions = (now: string, other: string, stop: Sides["stop"], otherFirst = false): Sides => {
  const names: [string, string] = otherFirst ? [other, now] : [now, other];
  const picks: Sides["pick"] = [(o, c) => keepMine(o, { ...c, yours: c.now }), keepMine];
  return {
    question: (c) => `${c.path} changed in ${now} and in ${other}. Which one do you want?`,
    all: [`All of ${names[0]}`, `All of ${names[1]}`],
    one: () => names,
    stop,
    pick: otherFirst ? [picks[1], picks[0]] : picks,
  };
};

/**
 * Runs a request that carries the changes. When both sides changed the same files, asks which
 * one to keep and runs it again. Without someone to ask, it stops: nothing was made.
 * `force` takes the first side.
 */
export async function settled<T>(ctx: Context, o: Outgoing, sides: Sides, opts: { force?: boolean; ask: boolean }, work: () => Promise<T>): Promise<T> {
  let all = opts.force ? sides.pick[0] : undefined;
  for (;;) {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof CliError) || e.apiError?.code !== "files_changed") throw e;
      const { conflicts, conflict_count } = e.apiError.details as { conflicts: Conflict[]; conflict_count: number };
      if (!all && (!ctx.prompt || !opts.ask)) {
        const more = conflict_count > 3 ? `, and ${conflict_count - 3} more` : "";
        throw new CliError(sides.stop(`${conflicts.slice(0, 3).map(sentence).join(", ")}${more}`, conflict_count), EXIT.conflict);
      }
      if (!all && conflicts.length > 1) {
        const u = ui(ctx.out);
        u.warn(`${conflict_count} files changed on both sides:`);
        for (const c of conflicts.slice(0, 10)) u.line(`  ${sentence(c)}`);
        if (conflict_count > 10) u.line(`  and ${conflict_count - 10} more`);
        const answer = await ctx.prompt!.select("Which ones do you want?", [...sides.all, "Choose for each file"].map((label) => ({ label })));
        if (answer < 2) all = sides.pick[answer];
      }
      for (const c of conflicts) {
        const pick = all ?? sides.pick[await ctx.prompt!.select(sides.question(c), sides.one(c).map((label) => ({ label })))]!;
        pick(o, c);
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
