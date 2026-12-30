import { existsSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { type DiskFile, markSynced, scan, syncPlan } from "../assets/list.js";
import type { AssetFile } from "../assets/files.js";
import { DEFAULT_LOCK, type LockConflict, lockHistory, lockState, writeLock } from "../assets/lock.js";
import { assertFolder, assertNoLinks, type AssetsProject, assetsProject, cleanFolder, editProjectFile, loadAssets, requireAssets } from "../assets/project.js";
import { assertFlags, buildChanges, changesHere, completeFolders, hasNoFolders, markSent, type Outgoing, settled } from "../assets/push.js";
import { originOf, Repo, settingsCommit, writeGitignore } from "../assets/repo.js";
import { LocalState } from "../assets/state.js";
import { AssetStore, type Change, type Comparison, names, type Origin, type Progress, type Settings, type Source, type Storage, type Version } from "../assets/store.js";
import { setTomlKey } from "../assets/toml.js";
import { ApiClient } from "../client.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson, table } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { targetName, type TaskFlags } from "./target.js";

export const ASSETS_HELP = `exwave assets: big files in versions

  assets add <folder>              Keep a folder in Exwave
  assets tag <tag> <path>…         Say what files are: a folder, a file or a pattern
  assets push                      Send what changed here: a new version, on top of the newest.
                                   Asks when a colleague changed the same file
  assets pull [version]            Get the newest version, or one by its number (42) or name (1.4).
                                   In a Git repository, get the one in ${DEFAULT_LOCK}, which
                                   goes with the current commit: pull latest gets the newest
  assets ls [version]              The files and what changed here, or a version's files
  assets ls --versions             The versions, and which one is live

Flags:
  --location fr|eu                 Where to keep the files, the first time (it cannot change later)
  --name <name>                    push: name the version, such as 1.4
  -m, --message <text>             push: say what changed, for your team
  --dry-run                        push: say what would be sent, send nothing (deploy assets
                                   --dry-run also says who would get what)
  --force                          pull: replace files you changed here (only if Exwave has your
                                   content). push: when a colleague changed the same file, yours
                                   counts, without a question
  --complete                       push, on a build machine: these folders are complete, so files
                                   that are not in them go
  --yes                            Do not ask

Everyone in the organization can push and pull. Only owners and admins make files live.
Only your team gets these files. Players get the ones with a tag that [access] in ${PROJECT_FILE}
opens, once they are live: exwave deploy assets, which asks what it needs the first time.
In [access], "players" is every player, "servers" your game servers, and any other name a
player group. Hidden files are left out.
One command per API operation: exwave api assets --help`;

export interface AssetsFlags extends TaskFlags {
  location?: string;
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  versions?: boolean;
  /** The folders here are complete, as on a build machine: files that are not here go. */
  complete?: boolean;
  /** A name for the version, such as 1.4. */
  name?: string;
  /** The person agrees to undo what somebody else changed. */
  undoChanges?: boolean;
  /** What the person says about the version. */
  message?: string;
}

const LOCATIONS = [
  { id: "eu", label: "European Union", hint: "eu" },
  { id: "fr", label: "France", hint: "fr" },
];

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1023.95 && i < units.length - 1);
  return `${n.toFixed(1)} ${units[i]}`;
}

const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
const total = (files: { size: number }[]) => files.reduce((sum, f) => sum + f.size, 0);

async function openStore(ctx: Context, config: Config, flags: AssetsFlags): Promise<AssetStore> {
  // The routes take the game's slug, so a key from outside needs no lookup, which it may not be allowed.
  if (!ctx.env.EXWAVE_API_KEY || !config.platform) await bindRemote(ctx, config, flags);
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  return new AssetStore(client, config.platform!, ctx.fetch, ctx.sleep);
}

/** Members of an organization can send files. What players get is for its owners and admins: says so, instead of a bare refusal. */
async function forAdmins<T>(ctx: Context, what: string, instead: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (!(e instanceof CliError) || e.apiError?.code !== "forbidden") throw e;
    if (ctx.env.EXWAVE_API_KEY) throw new CliError(`EXWAVE_API_KEY may not ${what}: in Nexus, give the key Write for Live assets.`, EXIT.forbidden);
    throw new CliError(`Only an owner or an admin of the organization can ${what}.${instead}`, EXIT.forbidden);
  }
}

/** Turns Asset Storage on the first time: the location cannot change later, so the person picks it. */
async function ensureStorage(ctx: Context, store: AssetStore, flags: AssetsFlags): Promise<Storage> {
  const storage = await store.storage();
  if (storage) return storage;
  let location = flags.location;
  if (location && !LOCATIONS.some((l) => l.id === location)) throw new UsageError(`--location must be fr or eu, not "${location}".`);
  if (!location) {
    if (!ctx.prompt) throw new UsageError("This game does not use Asset Storage yet. Run exwave assets push --location fr (or eu) once; the location cannot change later.");
    location = LOCATIONS[await ctx.prompt.select("Where should this game's files live? It cannot change later.", LOCATIONS)]!.id;
  }
  const enabled = await forAdmins(ctx, "turn on Asset Storage", "", store.enable(location));
  ui(ctx.out).ok(`Turned on Asset Storage (${LOCATIONS.find((l) => l.id === location)!.label})`);
  return enabled;
}

/** Lists up to ten names, one per line. */
function show(ctx: Context, paths: string[], mark = " "): void {
  const u = ui(ctx.out);
  for (const p of paths.slice(0, 10)) u.line(`${mark} ${p}`);
  if (paths.length > 10) u.line(`${mark} and ${paths.length - 10} more`);
}

interface Work {
  p: AssetsProject;
  state: LocalState;
  repo: Repo | undefined;
}

function start(ctx: Context, p: AssetsProject): Work {
  return { p, state: LocalState.open(p.root, p.config.game ?? ""), repo: Repo.open(p.root, ctx.env, ctx.cwd) };
}

const CHOOSE = "exwave assets push asks which one to keep.";

/** What a push or a deployment sends from this disk. */
interface Sending extends Work, Outgoing {
  disk: Map<string, DiskFile>;
  /** The project gave up changes in Git that the version it builds on still has. */
  takesBack?: boolean;
  /** A second merged branch, which needs a version of its own before this one. */
  mergeFirst?: number;
}

async function readFolders(ctx: Context, w: Work, flags: AssetsFlags): Promise<Map<string, DiskFile>> {
  assertFlags(flags);
  const u = ui(ctx.out);
  const reading = u.spinner("Reading the assets folders");
  const { files, links } = await scan(w.p, w.state).finally(() => reading.stop());
  for (const path of links) u.warn(`Left out ${path}: it is a link, not a file.`);
  return files;
}

const noFiles = (p: AssetsProject) => new CliError(`There are no files to push in ${p.folders.map((f) => f || p.single).join(", ")}.`, EXIT.usage);

async function readChanges(ctx: Context, w: Work, flags: AssetsFlags): Promise<Sending> {
  const disk = await readFolders(ctx, w, flags);
  if (disk.size === 0 && w.state.syncedPaths().length === 0) throw noFiles(w.p);
  const change = flags.complete ? completeFolders(w.p, disk) : changesHere(w.p, disk, w.state);
  return { ...w, disk, change, theirs: new Map() };
}

/** A deploy from a commit changes only what the commit or its build changed. Everything else stays as it is live. */
const fromCommit = (s: Sending) => s.change.based_on === "live";

/** How a person settles what a build machine can't: a push that joins both sides, and asks. */
async function howToSettle(s: Sending, store: AssetStore): Promise<string> {
  const { commit_version } = s.change;
  const branch = commit_version !== undefined && (await find(store, commit_version))?.on_branch;
  // A branch that was merged in Git is still to be joined. Otherwise what is live is apart from the team's versions.
  const live = branch ? undefined : (await find(store, "live"))?.number;
  return `On your computer, run exwave assets pull${live === undefined ? "" : ` ${live}`}, then exwave assets push, which asks which one to keep. Then commit ${s.p.lockName}.`;
}

async function readBuild(ctx: Context, w: Work, store: AssetStore, flags: AssetsFlags): Promise<Sending> {
  const disk = await readFolders(ctx, w, flags);
  const commit = await lockedVersion(w, store);
  const change: Change = { ...buildChanges(w.p, disk, w.state, flags.complete === true), based_on: "live", ...(commit === undefined ? {} : { commit_version: Number(commit) }) };
  return { ...w, disk, change, theirs: new Map() };
}

/** Lists what is about to be sent, compared with what this computer had. */
function showChanges(ctx: Context, s: Sending): void {
  if (s.change.replace) return;
  show(ctx, s.change.files.filter((f) => s.state.synced(f.path) === undefined).map((f) => f.path), "+");
  show(ctx, s.change.files.filter((f) => s.state.synced(f.path) !== undefined).map((f) => f.path), "~");
  show(ctx, s.change.removed.map((f) => f.path), "-");
}

/** Makes the version, then brings this disk in step with what the person chose. */
async function send(ctx: Context, store: AssetStore, s: Sending, flags: AssetsFlags): Promise<{ version: Version; sent: AssetFile[]; origin: ReturnType<typeof originOf> }> {
  const { state, p } = s;
  const u = ui(ctx.out);
  const origin = { ...originOf(p, s.repo, ctx.env), ...(flags.message ? { message: flags.message } : {}) };
  const words = { ...origin, ...(flags.name === undefined ? {} : { name: flags.name }) };
  const bar = progress(ctx);
  if (s.mergeFirst !== undefined) {
    const first: Outgoing = { change: { files: [], removed: [], merge: s.mergeFirst, lock_history: s.change.lock_history }, theirs: s.theirs };
    await settled(ctx, first, { force: flags.force, ask: !flags.yes }, () => store.register(first.change, origin, sourceOf(s, s.disk), bar.start)).catch((e) => {
      bar.stop();
      throw e;
    });
  }
  const { version, sent } = await settled(ctx, s, { force: flags.force, ask: !flags.yes, advice: fromCommit(s) ? () => howToSettle(s, store) : undefined }, () => {
    const made = store.register(s.change, words, sourceOf(s, s.disk), bar.start);
    return flags.name === undefined ? made : forAdmins(ctx, "name a version", " Run the command without --name.", made);
  }).finally(bar.stop);
  showChanges(ctx, s);
  const ready = () => u.ok(`Version ${called(version)} is in Exwave: ${count(version.file_count)}, ${sent.length > 0 ? `${count(sent.length)} sent (${formatBytes(total(sent))})` : "nothing new to send"}`);
  // It is not what this disk has, nor what the commit names: nothing to remember here.
  if (fromCommit(s)) {
    ready();
    return { version, sent, origin };
  }
  markSent(state, s.change, s.disk);
  state.save();
  await placeTheirs(ctx, store, s);
  // A version that builds on others' changes: this disk does not have them yet.
  let behind = !s.change.replace && version.number !== state.version && (s.change.merge !== undefined || s.takesBack || (version.based_on ?? undefined) !== state.version);
  if (behind && version.file_count === s.disk.size) {
    const files = await store.versionFiles(version.number);
    behind = files.some((f) => s.disk.get(f.path)?.sha256 !== f.sha256);
  }
  if (!behind) state.version = version.number;
  state.save();
  ready();
  if (lock(s, version.number)) u.line(`Commit ${p.lockName}: it names the version that goes with your code.`);
  if (version.on_branch) {
    const main = s.repo?.mainBranch() ?? "the main branch";
    u.line(origin.branch ? `This version stays on the Git branch ${origin.branch} until you merge it into ${main}.` : `This version stays apart, because ${main} does not have this commit.`);
  }
  if (behind && s.takesBack) u.line(`The files on this computer are not the same as in this version. Get them with ${u.c.code("exwave assets pull")}`);
  else if (behind) u.line(`It can have changes from others that are not on this computer. Get them with ${u.c.code("exwave assets pull")}`);
  return { version, sent, origin };
}

/** Puts the files here for which the person took the colleague's side. */
async function placeTheirs(ctx: Context, store: AssetStore, s: Sending): Promise<void> {
  const { state, disk, theirs } = s;
  if (theirs.size === 0) return;
  const { untouched, place } = writer(s, disk);
  const wanted: AssetFile[] = [];
  const saved: string[] = [];
  for (const [path, f] of theirs) {
    if (f) wanted.push(f);
    else if (await untouched(path)) {
      const here = disk.get(path);
      if (here) {
        assertNoLinks(s.p, here.file);
        rmSync(here.file);
      }
      state.setSynced(path, undefined);
    } else saved.push(path);
  }
  const nowhere = await store.download(wanted, () => state.temp(), async (f, temp) => {
    if (!(await place(f, temp))) saved.push(f.path);
  });
  theirs.clear();
  if (saved.length > 0) ui(ctx.out).warn(`Kept ${names(saved.map((path) => ({ path })))}: you saved it in the meantime.`);
  if (nowhere.length > 0) ui(ctx.out).warn(`Exwave does not have ${names(nowhere)} any more.`);
}

/** The lock file names versions of the project's own game, not of another one an env points at. */
const ownGame = (config: Config) => config.project?.game !== undefined && config.game === config.project.game;

/** True when the lock file changed, and should be committed. */
function lock(w: Work, version: number): boolean {
  // Without Git, only when the project has the file already: other tools can carry it too.
  return (w.repo !== undefined || existsSync(w.p.lock)) && ownGame(w.p.config) && writeLock(w.p.lock, { game: w.p.config.project!.game!, version });
}

/** Finds a content on this computer. */
function sourceOf(w: Work, disk?: Map<string, DiskFile>): Source {
  let byContent: Map<string, string> | undefined;
  return async (f) => {
    byContent ??= new Map([...(disk ?? (await scan(w.p, w.state)).files).values()].map((d) => [d.sha256, d.file]));
    return byContent.get(f.sha256);
  };
}

function progress(ctx: Context): { start: (missing: { files: number }) => Progress; stop: () => void } {
  let spin: ReturnType<ReturnType<typeof ui>["spinner"]> | undefined;
  let files = 0;
  let bytes = 0;
  return {
    start(missing) {
      const text = () => `Sending ${files}/${missing.files} (${formatBytes(bytes)})`;
      spin ??= ui(ctx.out).spinner(text());
      return {
        sent(f) {
          files++;
          bytes += f.size;
          spin!.update(text());
        },
      };
    },
    stop: () => spin?.stop(),
  };
}

async function push(ctx: Context, flags: AssetsFlags): Promise<void> {
  const u = ui(ctx.out);
  await firstFolder(ctx, flags, false);
  const p = requireAssets(ctx, flags);
  const w = start(ctx, p);
  if (!flags.dryRun) await checkGitignore(ctx, w, flags);
  const s = await readChanges(ctx, w, flags);
  s.state.save();
  const store = await openStore(ctx, p.config, flags);
  u.info(`Pushing assets to ${targetName(p.config)}`);
  if (flags.dryRun) {
    const { files } = s.change;
    const storage = await store.storage();
    if (storage) await followBranch(ctx, s, store, "push");
    const missing = storage ? (await settled(ctx, s, { force: flags.force, ask: false }, () => store.compare(s.change))).to_send : { files: files.length, bytes: total(files) };
    if (ctx.out.json) return printJson(ctx.out, { files: s.disk.size, to_send: missing, dry_run: true });
    showChanges(ctx, s);
    return u.info(`Would send ${count(missing.files)} (${formatBytes(missing.bytes)}). Nothing was changed.`);
  }
  await ensureStorage(ctx, store, flags);
  await followBranch(ctx, s, store, "push");
  const { version, sent } = await send(ctx, store, s, flags);
  if (ctx.out.json) printJson(ctx.out, { version: version.number, name: version.name ?? null, files: version.file_count, bytes: version.total_bytes, sent: sent.length, sent_bytes: total(sent) });
}

/** Writes and deletes files here, never one the person saved since the folders were read. */
function writer({ p, state }: Work, disk: Map<string, DiskFile>) {
  const untouched = async (path: string): Promise<boolean> => {
    const here = disk.get(path);
    if (!here) return !existsSync(join(p.base, path));
    return existsSync(here.file) && (await state.hash(path, here.file)).sha256 === here.sha256;
  };
  const place = async (f: AssetFile, temp: string): Promise<boolean> => {
    const file = disk.get(f.path)?.file ?? join(p.base, f.path);
    assertNoLinks(p, file);
    if (!(await untouched(f.path))) return false;
    if (existsSync(file) && !statSync(file).isFile()) throw new CliError(`${f.path} is a file in this version, and a folder here. Move the folder, then run exwave assets pull.`, EXIT.conflict);
    state.place(temp, file);
    state.setSynced(f.path, f.sha256);
    return true;
  };
  return { untouched, place };
}

interface Synced {
  downloaded: AssetFile[];
  removed: string[];
  own: string[];
  conflicts: string[];
  /** In the list, but Exwave does not have them yet. */
  nowhere: AssetFile[];
}

/**
 * Brings the assets folders in step with a version. A file the person changed stays, and so
 * does one whose content Exwave does not have.
 */
async function sync(ctx: Context, w: Work, store: () => Promise<AssetStore>, listed: AssetFile[], opts: { force?: boolean }): Promise<Synced> {
  const u = ui(ctx.out);
  const { p, state } = w;
  const reading = u.spinner("Reading the assets folders");
  const { files: disk } = await scan(p, state).finally(() => reading.stop());
  const plan = syncPlan(p, listed, disk, state);
  const want = new Map(listed.map((f) => [f.path, f]));
  if (plan.outside.length > 0) u.warn(`Left out ${names(plan.outside.map((path) => ({ path })))}: not in an assets folder of ${PROJECT_FILE}.`);
  const { write } = plan;
  if (opts.force && plan.own.length + plan.conflicts.length > 0) {
    const mine = [...plan.own, ...plan.conflicts].map((path) => disk.get(path)!);
    const stored = await (await store()).stored(mine);
    const only = mine.filter((f) => !stored.has(f.sha256));
    if (only.length > 0) throw new CliError(`Exwave does not have your version of ${names(only)}, so it was not replaced. Send it first (exwave assets push), or delete the file.`, EXIT.conflict);
    for (const f of mine) {
      const listedFile = want.get(f.path);
      if (listedFile) write.push(listedFile);
      else plan.remove.push(f);
    }
    plan.own = [];
    plan.conflicts = [];
  }

  // Never lose a content: a file that Exwave does not have stays.
  const going = [...plan.remove, ...write.flatMap((f) => disk.get(f.path) ?? [])];
  const stored = going.length > 0 ? await (await store()).stored(going) : new Set<string>();
  const only = new Set(going.filter((f) => !stored.has(f.sha256)).map((f) => f.path));
  plan.own.push(...only);

  const result: Synced = { downloaded: [], removed: [], own: plan.own, conflicts: plan.conflicts, nowhere: [] };
  const { untouched, place } = writer(w, disk);
  for (const f of plan.remove) {
    if (only.has(f.path) || !(await untouched(f.path))) continue;
    assertNoLinks(p, f.file);
    rmSync(f.file);
    state.setSynced(f.path, undefined);
    result.removed.push(f.path);
  }
  const download = write.filter((f) => !only.has(f.path));
  if (download.length > 0) {
    let done = 0;
    const text = () => `Downloading ${done}/${download.length} (${formatBytes(total(download))})`;
    const spin = u.spinner(text());
    try {
      result.nowhere = await (await store()).download(
        download,
        () => state.temp(),
        async (f, temp) => {
          (await place(f, temp)) ? result.downloaded.push(f) : result.own.push(f.path);
          done++;
          spin.update(text());
        },
      );
    } catch (e) {
      state.save();
      throw e;
    } finally {
      spin.stop();
    }
  }
  const after = await scan(p, state);
  markSynced(state, listed, after.files);
  state.save();
  return result;
}

function showSync(ctx: Context, r: Synced, files: number): void {
  const u = ui(ctx.out);
  if (r.downloaded.length > 0) u.ok(`Downloaded ${count(r.downloaded.length)} (${formatBytes(total(r.downloaded))})`);
  if (r.removed.length > 0) u.ok(`Removed ${count(r.removed.length)} that ${r.removed.length === 1 ? "is" : "are"} not in this version`);
  if (r.conflicts.length > 0) {
    u.warn(`Kept your version of ${names(r.conflicts.map((path) => ({ path })))}, which also changed in the version you got. ${CHOOSE}`);
  }
  if (r.own.length > 0) u.info(`Kept ${count(r.own.length)} you changed here: ${names(r.own.map((path) => ({ path })))}`);
  if (r.nowhere.length > 0) {
    u.warn(`Exwave does not have ${names(r.nowhere)} any more.`);
  }
  if (r.downloaded.length + r.removed.length + r.own.length + r.conflicts.length + r.nowhere.length === 0) u.ok(`Nothing to download: all ${count(files)} are here`);
}

/**
 * `pull` on a game server: the live version, with a key that only reads game files. Without
 * exwave.toml, the files go below the current folder.
 */
async function pullGameFiles(ctx: Context, config: Config, project: AssetsProject | undefined, store: AssetStore, ref: string | undefined, flags: AssetsFlags): Promise<void> {
  const state = LocalState.open(config.root, config.game ?? "");
  const before = state.syncedPaths();
  const { version, files } = await store.gameFiles(ref, before.map((path) => state.synced(path)!));
  // Read only the folders the files are in, not everything around them.
  const paths = [...files.map((f) => f.path), ...before];
  const folders = paths.some((path) => !path.includes("/")) ? [""] : [...new Set(paths.map((path) => path.split("/")[0]!))];
  const p = project ?? { config, root: config.root, base: config.root, folders, single: undefined, lock: join(config.root, DEFAULT_LOCK), lockName: DEFAULT_LOCK };
  ui(ctx.out).info(`Getting version ${version} from ${targetName(config)}`);
  const r = await sync(ctx, { p, state, repo: undefined }, async () => store, files, { force: flags.force });
  showSync(ctx, r, files.length);
  if (ctx.out.json) printJson(ctx.out, { version, files: files.length, downloaded: r.downloaded.length, downloaded_bytes: total(r.downloaded), removed: r.removed.length, kept: [...r.own, ...r.conflicts], missing: r.nowhere.map((f) => f.path) });
  if (r.nowhere.length > 0) throw new CliError(`${count(r.nowhere.length)} of ${files.length} could not be downloaded.`, EXIT.notFound);
}

const lockOf = (w: Work) => (ownGame(w.p.config) ? lockState(w.p.lock, w.p.config.game!, w.repo) : {});

/** A version, or undefined when there is none (any more). */
async function find(store: AssetStore, ref: string | number): Promise<Version | undefined> {
  try {
    return await store.version(String(ref));
  } catch (e) {
    if (e instanceof CliError && e.apiError?.code === "version_not_found") return undefined;
    throw e;
  }
}

/**
 * The version in the lock file. A Git merge can leave two: when both are the team's, the
 * higher one has the other's files. When one was made on a branch, only a push joins them.
 */
const isApart = async (store: AssetStore, v: number) => Boolean((await find(store, v))?.on_branch);

const twoVersions = (w: Work, { ours, theirs }: LockConflict) => new CliError(`${w.p.lockName} names two versions after a Git conflict, ${ours} and ${theirs}. Join them with: exwave assets push`, EXIT.conflict);

async function lockedVersion(w: Work, store: AssetStore): Promise<string | undefined> {
  const { version, conflict } = lockOf(w);
  if (!conflict) return version?.toString();
  const { base, ours, theirs } = conflict;
  // The higher one contains the other, unless a side went back in Git or is a branch.
  const simple = base !== undefined && Math.min(ours, theirs) > base && !(await isApart(store, ours)) && !(await isApart(store, theirs));
  if (!simple) throw twoVersions(w, conflict);
  return String(Math.max(ours, theirs));
}

/**
 * Follows the Git branch. Work on a branch builds on the version in the lock file and stays
 * apart. Once the branch is merged in Git, the next push brings its files to everyone.
 */
/** Would these changes add anything to the version they build on? */
async function addsSomething(store: AssetStore, change: Omit<Change, "files" | "removed">): Promise<boolean> {
  try {
    return (await store.compare({ files: [], removed: [], ...change })).version === null;
  } catch (e) {
    const code = e instanceof CliError ? e.apiError?.code : undefined;
    if (code === "version_not_found") return false;
    if (code === "files_changed") return true;
    throw e;
  }
}

/** The newest version must not drop work that only this project's version has. Says whether it brings back what the project gave up in Git. */
async function checkLatest(w: Work, store: AssetStore, newest: number): Promise<boolean> {
  const { version, conflict } = lockOf(w);
  const main = w.repo?.mainBranch() ?? "the main branch";
  for (const v of conflict ? [conflict.ours, conflict.theirs] : version === undefined ? [] : [version]) {
    if (await addsSomething(store, { merge: v })) {
      throw new CliError(`The newest version, ${newest}, does not have the files of version ${v}, which ${w.p.lockName} names. ${w.repo?.apartFromMain() ? `Merge this branch into ${main}, then run` : "Run"} exwave assets push from ${main} first. To get the newest version without them: exwave assets pull ${newest}`, EXIT.conflict);
    }
  }
  if (!w.repo || !ownGame(w.p.config)) return false;
  const lock_history = lockHistory(w.p.lock, w.p.config.game!, w.repo);
  return lock_history.steps.length > 0 && addsSomething(store, { lock_history });
}

/** Tells Exwave where in Git this work is: on which version it builds, what was merged, and how the project's version changed. */
async function followBranch(ctx: Context, s: Sending, store: AssetStore, what: "push" | "deploy"): Promise<void> {
  if (!s.repo || !ownGame(s.p.config)) return;
  const { change } = s;
  const { version, conflict } = lockOf(s);
  if (conflict && what === "deploy") throw twoVersions(s, conflict);
  const main = !s.repo.apartFromMain();
  if (!main) change.based_on = conflict?.ours ?? version ?? (await find(store, "latest"))?.number;
  if (!ctx.env.CI) {
    const history = lockHistory(s.p.lock, s.p.config.game!, s.repo);
    if (history.steps.length > 0) {
      s.takesBack = await addsSomething(store, { based_on: change.based_on, lock_history: history });
      change.lock_history = history;
      if (s.takesBack) ui(ctx.out).info(`The project went back in Git, so this ${what} takes those changes back${main ? " for your team" : ""} too.`);
    }
  }
  if (!main) change.merge = conflict?.theirs;
  else {
    const named = conflict ? [conflict.ours, conflict.theirs] : version === undefined ? [] : [version];
    const branches: number[] = [];
    for (const v of named) if (await isApart(store, v)) branches.push(v);
    [change.merge, s.mergeFirst] = branches;
  }
}

async function pull(ctx: Context, ref: string | undefined, flags: AssetsFlags): Promise<void> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project && ctx.env.EXWAVE_API_KEY && config.platform) return pullGameFiles(ctx, config, undefined, await openStore(ctx, config, flags), ref, flags);
  const p = requireAssets(ctx, flags);
  const w = start(ctx, p);
  const store = await openStore(ctx, p.config, flags);
  const asked = ref ?? (await lockedVersion(w, store)) ?? "latest";
  let version: Version;
  try {
    version = await store.version(asked);
  } catch (e) {
    if (e instanceof CliError && e.exitCode === EXIT.forbidden) return pullGameFiles(ctx, p.config, p, store, asked === "latest" ? undefined : asked, flags);
    if (asked === "latest" && e instanceof CliError && e.apiError?.code === "version_not_found") throw new CliError("Nothing was pushed for this game yet. Send your files with: exwave assets push", EXIT.notFound);
    throw e;
  }
  const { number } = version;
  await checkGitignore(ctx, w, flags);
  const listed = (await store.versionFiles(number)).map(({ path, sha256, size }) => ({ path, sha256, size }));
  ui(ctx.out).info(`Getting version ${number} from ${targetName(p.config)}`);
  const back = asked === "latest" && !ctx.env.CI && (await checkLatest(w, store, number));
  const r = await sync(ctx, w, async () => store, listed, { force: flags.force });
  w.state.version = number;
  w.state.save();
  showSync(ctx, r, listed.length);
  if (lock(w, number)) ui(ctx.out).ok(`${p.lockName} now names version ${number}`);
  if (back) ui(ctx.out).warn(`The project went back in Git, and this brings those changes in again. To take them back for your team instead, restore the file (git restore ${p.lockName}), then run exwave assets push.`);
  if (ctx.out.json) {
    printJson(ctx.out, {
      version: number,
      files: listed.length,
      downloaded: r.downloaded.length,
      downloaded_bytes: total(r.downloaded),
      removed: r.removed.length,
      kept: [...r.own, ...r.conflicts],
      missing: r.nowhere.map((f) => f.path),
    });
  }
  if (r.nowhere.length > 0) throw new CliError(`${count(r.nowhere.length)} of ${listed.length} could not be downloaded.`, EXIT.notFound);
}

/** "42", or "42 (1.4)" when the version has a name. */
const called = (v: { number: number; name?: string | null }) => (v.name ? `${v.number} (${v.name})` : String(v.number));

/** A path or pattern typed in the current folder, as the project's root sees it. */
function fromRoot(ctx: Context, root: string, path: string): string {
  const inside = relative(root, resolvePath(ctx.cwd, path)).replaceAll("\\", "/");
  if (inside === ".." || inside.startsWith("../") || isAbsolute(inside)) throw new UsageError(`${path} is outside the project (${root}).`);
  return inside.normalize("NFC");
}

/** In a Git repository, offers to keep the assets folders out of Git: all of each folder, Unity's .meta files too. */
async function offerGitignore(ctx: Context, { p, repo, state }: Work, flags: AssetsFlags): Promise<void> {
  if (!repo) return;
  const u = ui(ctx.out);
  const folders = p.single === undefined ? p.folders : [p.single];
  const tracked = folders.flatMap((f) => repo.tracked(f));
  const open = folders.filter((f) => !repo.ignores(f));
  if (open.length + tracked.length === 0) return;
  const also = tracked.length > 0 ? ` Git's next commit then leaves out ${count(tracked.length)} it has today; they stay on your disk.` : "";
  if (!flags.yes && !(await ctx.prompt?.confirm(`Keep ${folders.join(", ")} out of Git, since Exwave has the files?${also}`, true))) {
    state.gitKeeps = Boolean(ctx.prompt);
    state.save();
    return u.warn(`Git keeps ${folders.join(", ")} too. To stop that: exwave assets add ${folders.join(" ")} --yes`);
  }
  if (open.length > 0 && writeGitignore(p.root, folders)) u.ok(`Added ${folders.join(", ")} to .gitignore`);
  if (tracked.length > 0) {
    repo.untrack(tracked);
    u.ok(`Took ${count(tracked.length)} out of Git's next commit`);
  }
}

async function add(ctx: Context, given: string[], flags: AssetsFlags): Promise<void> {
  const u = ui(ctx.out);
  if (given.length === 0) throw new UsageError("Name the folder: exwave assets add <folder>, such as Art.");
  const { config, project } = loadAssets(ctx, flags);
  const root = config.root;
  const added = given.map((g) => {
    const folder = fromRoot(ctx, root, g);
    if (!folder) throw new UsageError("Add a folder of the project, not the whole project.");
    assertFolder(folder, "exwave assets add");
    const full = join(root, folder);
    // Already an assets folder, whose files were not downloaded here yet.
    if (!existsSync(full) && project && (project.single === folder || project.folders.includes(folder))) return folder;
    if (!existsSync(full)) throw new CliError(`There is no folder ${folder} in ${root}.`, EXIT.usage);
    if (!statSync(full).isDirectory()) throw new CliError(`${folder} is a file. Add the folder it is in.`, EXIT.usage);
    return folder;
  });
  const before = project?.single !== undefined ? [project.single] : (project?.folders ?? []);
  const below = (f: string, g: string) => f !== g && f.startsWith(`${g}/`);
  const all = [...new Set([...before, ...added])];
  const folders = all.filter((f) => !all.some((g) => below(f, g)));

  // Paths started inside `folder`; with `folders` they start at the project's root.
  const moved = project?.single !== undefined && (folders.length !== 1 || folders[0] !== project.single) ? project.single : undefined;
  const changed = editProjectFile(root, (text) => {
    if (project?.single !== undefined && moved === undefined) return text;
    let next = setTomlKey(moved === undefined ? text : setTomlKey(text, ["assets"], "folder", undefined, PROJECT_FILE), ["assets"], "folders", folders, PROJECT_FILE);
    if (moved === undefined) return next;
    for (const [tag, patterns] of Object.entries(config.project?.assets?.tags ?? {})) {
      if (Array.isArray(patterns)) next = setTomlKey(next, ["assets", "tags"], tag, patterns.map((x) => `${moved}/${cleanFolder(String(x))}`), PROJECT_FILE);
    }
    return next;
  });
  if (changed) u.ok(`Added ${added.join(", ")} to ${PROJECT_FILE}`);
  const p = assetsProject(loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env }))!;
  const w = start(ctx, p);
  if (moved !== undefined) {
    const move = (path: string) => `${moved}/${path}`;
    w.state.movePaths(move);
    w.state.save();
  }

  await offerGitignore(ctx, w, flags);

  // The first push works at once when the game's storage is on. Marking a folder works without a network too.
  try {
    await ensureStorage(ctx, await openStore(ctx, p.config, flags), flags);
  } catch (e) {
    if (!(e instanceof CliError) || (e instanceof UsageError && flags.location)) throw e;
    u.warn(`Asset Storage is not ready yet: ${e.message}`);
  }
  if (ctx.out.json) return printJson(ctx.out, { folders, git: Boolean(w.repo) });
  u.line(`Next: send the files with ${u.c.code("exwave assets push")}`);
}

/** `assets tag season-2 Levels/Season2`: writes it to exwave.toml. Exwave reads the patterns, not the CLI. */
function tag(ctx: Context, name: string | undefined, given: string[], flags: AssetsFlags): void {
  const u = ui(ctx.out);
  const p = requireAssets(ctx, flags);
  const tags = p.config.project?.assets?.tags ?? {};
  if (!name || given.length === 0) throw new UsageError("Name the tag and what it covers: exwave assets tag season-2 Levels/Season2");
  const now = tags[name] ?? [];
  if (!Array.isArray(now)) throw new CliError(`${PROJECT_FILE}: the tag ${name} must be a list of paths.`, EXIT.usage);
  const patterns = given.map((g) => {
    const path = fromRoot(ctx, p.root, g);
    if (p.single === undefined) return path;
    // Tags use the same paths as the list, which start inside the one folder.
    if (path === p.single) return "**";
    return path.startsWith(`${p.single}/`) ? path.slice(p.single.length + 1) : g;
  });
  const next = [...new Set([...(now as string[]), ...patterns])];
  const changed = editProjectFile(p.root, (text) => (next.length === now.length ? text : setTomlKey(text, ["assets", "tags"], name, next, PROJECT_FILE)));
  if (ctx.out.json) return printJson(ctx.out, { tag: name, covers: next });
  u.ok(`${changed ? "" : "Already there: "}${name} covers ${next.join(", ")}`);
  if (p.config.project?.access?.[name] === undefined) {
    u.line(`Only your team gets these files until ${PROJECT_FILE} opens the tag. For game servers and every player:`);
    u.line(`  [access]`);
    u.line(`  ${name} = ["servers", "players"]`);
  }
}

async function ls(ctx: Context, ref: string | undefined, flags: AssetsFlags): Promise<void> {
  const { out } = ctx;
  const p = requireAssets(ctx, flags);
  if (flags.versions) {
    const store = await openStore(ctx, p.config, flags);
    const versions = (await store.storage()) ? await store.versions() : [];
    if (out.json) return printJson(out, { data: versions });
    if (versions.length === 0) return out.err("No version yet. The first push makes one.");
    const rows = versions.map((v) => [String(v.number), v.name ?? "", v.created_at.slice(0, 16).replace("T", " "), v.branch ?? "", v.author ?? "", String(v.file_count), formatBytes(v.total_bytes), v.live_in.length > 0 ? `live in ${v.live_in.join(", ")}` : "", v.message ?? ""]);
    for (const line of table([["VERSION", "NAME", "PUSHED", "BRANCH", "BY", "FILES", "SIZE", "", "MESSAGE"], ...rows])) out.out(line.trimEnd());
    return;
  }
  if (ref) {
    const store = await openStore(ctx, p.config, flags);
    const { number } = await store.version(ref);
    const files = await store.versionFiles(number);
    if (out.json) return printJson(out, { version: number, data: files });
    for (const line of table([["PATH", "SIZE", "TAGS", "WHO GETS IT WHEN LIVE"], ...files.map((f) => [f.path, formatBytes(f.size), f.tags.join(", "), f.who.text])])) out.out(line.trimEnd());
    return;
  }
  const w = start(ctx, p);
  const { files: disk } = await scan(p, w.state);
  w.state.save();
  const rows = [...new Set([...w.state.syncedPaths(), ...disk.keys()])].sort().map((path) => {
    const [had, here] = [w.state.synced(path), disk.get(path)];
    return { path, size: here?.size ?? null, state: !here ? "not here" : had === undefined ? "new" : here.sha256 === had ? "" : "changed" };
  });
  if (out.json) return printJson(out, { data: rows.map((r) => ({ ...r, state: r.state || "listed" })) });
  if (rows.length === 0) return out.err("No files yet in the assets folders.");
  for (const line of table([["PATH", "SIZE", ""], ...rows.map((r) => [r.path, r.size === null ? "" : formatBytes(r.size), r.state])])) out.out(line.trimEnd());
}

/** `exwave assets add|tag|push|pull|ls`. */
export async function assets(ctx: Context, argv: string[], flags: AssetsFlags): Promise<void> {
  const [command, first, ...more] = argv;
  const atMost = (n: number) => {
    if (argv.length - 1 > n) throw new UsageError("Too many arguments. See: exwave assets --help");
  };
  switch (command) {
    case "add":
      return add(ctx, argv.slice(1), flags);
    case "tag":
      return tag(ctx, first, more, flags);
    case "push":
      atMost(0);
      return push(ctx, flags);
    case "pull":
      atMost(1);
      return pull(ctx, first, flags);
    case "resolve":
      throw new UsageError(`exwave assets resolve is not needed. ${CHOOSE}`);
    case "ls":
    case "list":
      atMost(1);
      return ls(ctx, first, flags);
    case "publish":
      throw new UsageError("exwave assets publish is gone: exwave deploy assets makes the files live, and [access] in exwave.toml says who gets them. See: exwave assets --help");
    default:
      throw new UsageError(`Unknown command "exwave assets ${command ?? ""}". See: exwave assets --help`);
  }
}

/** A tag for a folder: "Levels/Season 2" is season-2. */
const tagFor = (folder: string) =>
  folder.split("/").at(-1)!.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "") || "game-files";

/**
 * The first upload: asks for the folder and, before going live, what its files are and who
 * can download them. Writes the answers to exwave.toml, so nobody has to edit it first.
 */
async function firstFolder(ctx: Context, flags: AssetsFlags, live: boolean): Promise<void> {
  const { config, project } = loadAssets(ctx, flags);
  if (!ctx.prompt || (project && project.folders.length > 0)) return;
  const u = ui(ctx.out);
  const root = config.root;
  const problem = (text: string): string | undefined => {
    try {
      const folder = fromRoot(ctx, root, text.trim());
      if (!text.trim() || !folder) return "Name one folder of the project, such as Levels.";
      assertFolder(folder, "exwave");
      return existsSync(join(root, folder)) && statSync(join(root, folder)).isDirectory() ? undefined : `There is no folder ${folder} here.`;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const folder = fromRoot(ctx, root, (await ctx.prompt.text("Which folder has the files to upload?", { validate: problem })).trim());
  const edits: [string[], string, string | string[]][] = [[["assets"], "folders", [folder]]];
  if (live && Object.keys(config.project?.assets?.tags ?? {}).length === 0) {
    const name = (await ctx.prompt.text("A tag that says what these files are", { initial: tagFor(folder) })).trim();
    const answers = [
      { label: "Every player and my game servers" },
      { label: "Players in some groups and my game servers", hint: "such as a season pass" },
      { label: "Only my game servers" },
      { label: "Nobody but my team, for now" },
    ];
    const who = await ctx.prompt.select("Who can download them?", answers);
    const access = who === 0 ? ["servers", "players"] : who === 1 ? ["servers", ...(await pickGroups(ctx, config, flags))] : who === 2 ? ["servers"] : [];
    edits.push([["assets", "tags"], name, [folder]], [["access"], name, access]);
  }
  editProjectFile(root, (text) => edits.reduce((t, [table, key, value]) => setTomlKey(t, table, key, value, PROJECT_FILE), text));
  u.ok(`Wrote your answers to ${PROJECT_FILE}. You can change them there.`);
  const p = requireAssets(ctx, flags);
  await offerGitignore(ctx, start(ctx, p), flags);
}

/** The folder can be older than the repository. Asks once: `git add` would put the large files in a commit. */
async function checkGitignore(ctx: Context, w: Work, flags: AssetsFlags): Promise<void> {
  if (!w.repo || ctx.env.CI || w.state.gitKeeps) return;
  const folders = w.p.single === undefined ? w.p.folders : [w.p.single];
  if (folders.every((f) => w.repo!.ignores(f))) return;
  // --yes is about sending and going live, not about changing what Git does.
  if (ctx.prompt && !flags.yes) return offerGitignore(ctx, w, flags);
  ui(ctx.out).warn(`Git does not leave out ${folders.join(", ")}: git add would put the files in a commit too. To change that: exwave assets add ${folders.join(" ")} --yes`);
}

async function pickGroups(ctx: Context, config: Config, flags: AssetsFlags): Promise<string[]> {
  const store = await openStore(ctx, config, flags);
  const groups = await store.groups();
  if (groups.length === 0) throw new CliError("This game has no player groups yet. Create one in Nexus, then run the command again.", EXIT.usage);
  const picked = await ctx.prompt!.multiselect("Which groups?", groups.map((g) => ({ label: g.name, hint: g.slug })));
  if (picked.length === 0) throw new CliError("No group was picked, so nothing was changed.", EXIT.usage);
  return picked.map((i) => groups[i]!.slug);
}

export interface AssetsDeployment {
  run(): Promise<void>;
}

const UNDOES = "Somebody changed this since your last deploy, and this deploy undoes it:";

/** What the person agreed to, to notice when it is not the same any more. */
const seen = (c: Comparison) => JSON.stringify([c.changed, c.files, c.access, c.undoes ?? []]);

function showComparison(ctx: Context, c: Comparison): void {
  const u = ui(ctx.out);
  const parts = [
    [c.files.added, "added"],
    [c.files.changed, "changed"],
    [c.files.removed, "removed"],
  ].filter(([n]) => n);
  u.info(`Assets: ${count(c.files.total)}${parts.length > 0 ? ` (${parts.map(([n, what]) => `${n} ${what}`).join(", ")})` : ""}, ${c.live?.version ? `version ${c.live.version} is live now${c.live.author ? `, by ${c.live.author}` : ""}` : "nothing is live yet"}`);
  for (const a of c.access) {
    u.line(a.message);
    if (a.effect === "opens") for (const path of a.examples.slice(0, 3)) u.line(`  ${u.c.dim(path)}`);
  }
  for (const w of c.warnings) u.warn(w.message);
}

/** Tags and access rules as exwave.toml has them. */
function settingsOf(config: Config): Settings {
  const project = config.project!;
  const env = config.envName ? project.envs?.[config.envName] : undefined;
  // An env with a game of its own is that game's production, so its rules apply there.
  const ownGame = env?.game !== undefined && env.game === config.game;
  const rules = ownGame ? [["production", env] as const] : Object.entries(project.envs ?? {});
  const envs = Object.fromEntries(rules.flatMap(([name, e]) => (e.access ? [[name, { access: e.access }]] : [])));
  return { tags: project.assets?.tags, access: project.access, ...(Object.keys(envs).length > 0 ? { envs } : {}) };
}

/**
 * The assets part of `exwave deploy`. First compares with what is live, says who gets
 * which files, and asks; `run` then sends the files and makes them live in one step.
 */
export async function prepareAssetsDeploy(ctx: Context, flags: AssetsFlags): Promise<AssetsDeployment> {
  const u = ui(ctx.out);
  if (!flags.dryRun) await firstFolder(ctx, flags, true);
  const p = requireAssets(ctx, flags);
  const w = start(ctx, p);
  if (!flags.dryRun) await checkGitignore(ctx, w, flags);
  const store = await openStore(ctx, p.config, flags);
  // Without the folders, there is only what the commit says: the same as on a build machine.
  const build = Boolean(ctx.env.CI) || hasNoFolders(p, w.state);
  const s = build ? await readBuild(ctx, w, store, flags) : await readChanges(ctx, w, flags);
  if (!flags.dryRun) await ensureStorage(ctx, store, flags);
  else if (!(await store.storage())) throw new CliError("This game does not use Asset Storage yet, so there is nothing live to compare with. To see what would be sent: exwave assets push --dry-run", EXIT.notFound);
  if (!build) await followBranch(ctx, s, store, "deploy");
  return deployment(ctx, s, store, flags);
}

/** Says when the version also has work that this person has not seen. */
async function showOthers(ctx: Context, s: Sending, store: AssetStore, c: Comparison): Promise<void> {
  if (s.change.based_on !== undefined) return;
  const newest = await find(store, "latest");
  if (!newest || newest.number === s.state.version || newest.number === c.live?.version) return;
  ui(ctx.out).line(`Version ${called(newest)} has changes that are not on this computer. They go live too. To get them first: exwave assets pull latest`);
}

async function deployment(ctx: Context, s: Sending, store: AssetStore, flags: AssetsFlags): Promise<AssetsDeployment> {
  const u = ui(ctx.out);
  const { p } = s;
  s.state.save();
  const settings = settingsOf(p.config);
  const advice = fromCommit(s) ? () => howToSettle(s, store) : undefined;
  const checkFiles = (c: Comparison): Comparison => {
    if (fromCommit(s) && c.files.total === 0 && !c.live?.version) throw noFiles(p);
    return c;
  };

  if (flags.dryRun) {
    const c = checkFiles(await settled(ctx, s, { force: flags.force, ask: false, advice }, () => store.compare({ ...s.change, ...settings })));
    if (ctx.out.json) printJson(ctx.out, { ...c, dry_run: true });
    else if (!c.changed) u.ok(`These files are already live: ${count(c.files.total)}`);
    else {
      showComparison(ctx, c);
      await showOthers(ctx, s, store, c);
      if (c.undoes?.length) u.warn(UNDOES);
      for (const x of c.undoes ?? []) u.line(x.message);
      u.info(`Would send ${count(c.to_send.files)} (${formatBytes(c.to_send.bytes)}). Nothing was changed.`);
    }
    return { run: async () => {} };
  }

  let undo = false;
  /** Someone may have closed a file in a hurry: --yes alone never undoes that. */
  const askToUndo = async (c: Comparison): Promise<void> => {
    undo = false;
    if (!c.undoes?.length) return;
    u.warn(UNDOES);
    for (const x of c.undoes) u.line(x.message);
    if (!flags.undoChanges) {
      if (flags.yes || !ctx.prompt) {
        throw new CliError(`Nothing was deployed, because it undoes what somebody changed since your last deploy: ${c.undoes.map((x) => x.message).join("; ")}. To keep it, make the same change in your project. To undo it, pass --undo-changes.`, EXIT.conflict);
      }
      if (!(await ctx.prompt.confirm("Undo these changes?", false))) throw new CliError(`Cancelled: nothing was deployed. To keep the changes, make them in your project too.`, EXIT.error);
    }
    undo = true;
  };

  let version: Version | undefined;
  const live = <T>(work: Promise<T>) => forAdmins(ctx, "make files live", ` ${version ? `Version ${version.number} is in Exwave: ask one of them to run exwave deploy assets.` : "Send your files for the team with: exwave assets push"}`, work);
  /** The files on this disk before they are sent, then the version made from them. */
  const compare = () => (version ? live(store.compare({ version: version.number, ...settings })) : settled(ctx, s, { ask: !flags.yes, advice }, () => live(store.compare({ ...s.change, ...settings }))));
  const compareAndAsk = async (c: Comparison): Promise<Comparison> => {
    if (!c.changed) return c;
    showComparison(ctx, c);
    if (!version) await showOthers(ctx, s, store, c);
    await askToUndo(c);
    if (flags.yes) return c;
    const question = `Make these files live for ${targetName(p.config)}?`;
    if (!ctx.prompt) throw new UsageError("Pass --yes to make these files live without a question.");
    if (!(await ctx.prompt.confirm(question))) throw new CliError("Cancelled: nothing was deployed.", EXIT.error);
    return c;
  };

  let compared = await compareAndAsk(checkFiles(await compare()));
  return {
    async run() {
      const done = (version: number, changed: boolean, id?: string) => {
        if (ctx.out.json) printJson(ctx.out, { version, changed, deployment: id ?? null, files: compared.files });
        else u.ok(`Assets version ${version} is ${changed ? "" : "already "}live: ${count(compared.files.total)}`);
      };
      const already = () => !compared.changed && compared.live?.version && flags.name === undefined;
      const goLive = async (number: number, origin: Origin) => {
        const { message, ...words } = { commit: settingsCommit(p, s.repo), ...origin };
        const { commit_version } = s.change;
        return live(store.deploy({ version: number, ...settings, expected_live: compared.live?.id ?? null, ...(undo ? { undo_changes: true as const } : {}), ...(commit_version === undefined ? {} : { commit_version }), ...words }));
      };
      const compareAgain = async (e: unknown, round: number) => {
        const code = e instanceof CliError ? e.apiError?.code : undefined;
        if ((code !== "live_changed" && code !== "undoes_changes") || round === 2) throw e;
        u.warn("Something was changed in the meantime. Here is the new comparison:");
        compared = await compareAndAsk(await compare());
      };

      if (fromCommit(s)) {
        for (let round = 0; ; round++) {
          // Also when nothing changes: Exwave has to know which commit is live.
          const same = already();
          if (same && s.change.commit_version === undefined) return done(compared.live!.version!, false);
          // Made again after something else went live: it builds on what is live.
          const { number, origin } = same ? { number: compared.live!.version!, origin: originOf(p, s.repo, ctx.env) } : await send(ctx, store, s, flags).then((m) => ({ number: m.version.number, origin: m.origin }));
          try {
            const d = await goLive(number, origin);
            return done(d.version, compared.changed, d.id);
          } catch (e) {
            await compareAgain(e, round);
          }
        }
      }

      if (already()) {
        await placeTheirs(ctx, store, s);
        s.state.save();
        return done(compared.live!.version!, false);
      }
      const made = await send(ctx, store, s, flags);
      version = made.version;
      // A colleague can push between the comparison and this version, which then has their files too.
      const now = await compare();
      if (seen(now) !== seen(compared)) {
        u.warn("A colleague pushed in the meantime. Here is the new comparison:");
        compared = await compareAndAsk(now);
      }
      for (let round = 0; ; round++) {
        try {
          const d = await goLive(version.number, made.origin);
          return done(d.version, d.id !== compared.live?.id, d.id);
        } catch (e) {
          await compareAgain(e, round);
          if (already()) return done(compared.live!.version!, false);
        }
      }
    },
  };
}
