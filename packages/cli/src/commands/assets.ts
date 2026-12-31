import { existsSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { type DiskFile, markSynced, scan, syncPlan } from "../assets/list.js";
import type { AssetFile } from "../assets/files.js";
import { DEFAULT_LOCK, lockState, writeLock } from "../assets/lock.js";
import { assertFolder, assertNoLinks, type AssetsProject, assetsProject, cleanFolder, editProjectFile, loadAssets, requireAssets, withFolders } from "../assets/project.js";
import { assertFlags, buildChanges, changesHere, completeFolders, hasNoFolders, HERE, markSent, type Outgoing, settled, versions } from "../assets/push.js";
import { originOf, Repo, settingsCommit, writeGitignore } from "../assets/repo.js";
import { LocalState } from "../assets/state.js";
import { AssetStore, type Change, type Comparison, names, type Origin, type Progress, type Settings, type Source, type Storage, type Version } from "../assets/store.js";
import { setTomlKey } from "../assets/toml.js";
import { ApiClient } from "../client.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson, table } from "../output.js";
import { isProduction } from "../environments.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { targetName, type TaskFlags } from "./target.js";

export const ASSETS_HELP = `exwave assets: big files in versions

  assets add <folder>              Keep a folder in Exwave
  assets tag <tag> <path>…         Say what files are: a folder, a file or a pattern
  assets push                      Send what changed here: a new version, whose number goes in
                                   ${DEFAULT_LOCK}. In a Git repository, commit that file
  assets pull [version]            Get the version in ${DEFAULT_LOCK}, which goes with the
                                   current commit, or one by its number (42) or name (1.4).
                                   Without Git: the newest
  assets merge [version]           Git has a conflict in ${DEFAULT_LOCK}: join both versions.
                                   With a number: bring that version into the project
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
                                   counts, without a question. merge: this side's counts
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
  await bindRemote(ctx, config, flags, { asWritten: Boolean(ctx.env.EXWAVE_API_KEY) });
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
async function ensureStorage(ctx: Context, config: Config, store: AssetStore, flags: AssetsFlags): Promise<Storage> {
  const storage = await store.storage();
  if (storage) return storage;
  // Storage belongs to the game, so only production can turn it on. [envs.dev].game is that game's production.
  if (config.gameFrom !== "envs" && !isProduction(config)) {
    throw new CliError(`${config.game} does not use Asset Storage yet. Turn it on once, for all its environments: exwave assets push --env production. That sends your files, and makes nothing live.`, EXIT.conflict);
  }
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

/** What a push sends from this disk. */
interface Sending extends Work, Outgoing {
  disk: Map<string, DiskFile>;
}

async function readFolders(ctx: Context, w: Work, flags: AssetsFlags): Promise<Map<string, DiskFile>> {
  const u = ui(ctx.out);
  const reading = u.spinner("Reading the assets folders");
  const { files, links } = await scan(w.p, w.state).finally(() => reading.stop());
  for (const path of links) u.warn(`Left out ${path}: it is a link, not a file.`);
  return files;
}

/** On a computer, the real files can be downloaded. Never send the small texts in their place. */
function assertNoLfs(disk: Map<string, DiskFile>): void {
  const left = [...disk.values()].filter((f) => f.lfs);
  if (left.length > 0) throw new CliError(`Git LFS has not downloaded ${names(left)}, so nothing was sent. Run git lfs pull first.`, EXIT.conflict);
}

/**
 * On a build machine, Git LFS files are often not downloaded. That is fine when the version
 * of this commit has the same ones: Exwave has the real files. Returns what the build may send.
 */
async function withoutLfs(store: AssetStore, w: Work, disk: Map<string, DiskFile>, complete: boolean): Promise<{ disk: Map<string, DiskFile>; left: Set<string> }> {
  const left = [...disk.values()].filter((f) => f.lfs);
  if (left.length === 0) return { disk, left: new Set() };
  const commit = lockedVersion(w);
  const real = left.map(({ path, lfs }) => ({ path, ...lfs! }));
  if (commit === undefined || (await store.compare({ git: true, based_on: commit, files: real, removed: [] })).version !== commit) {
    throw new CliError(
      `${names(left)} ${left.length === 1 ? "is" : "are"} in Git LFS and not downloaded here, and ${commit === undefined ? `there is no ${w.p.lockName} that names their version` : `version ${commit}, which ${w.p.lockName} names, has other files`}. Nothing was deployed. On a computer with the real files (git lfs pull), run exwave assets push, then commit ${w.p.lockName}.`,
      EXIT.conflict,
    );
  }
  const all = new Map([...disk].map(([path, f]) => [path, f.lfs ? { ...f, ...f.lfs } : f]));
  // A complete folder is sent as a whole. Otherwise the version of the commit brings these files.
  return { disk: all, left: new Set(complete ? [] : real.map((f) => f.path)) };
}

const noFiles = (p: AssetsProject) => new CliError(`There are no files to push in ${p.folders.map((f) => f || p.single).join(", ")}.`, EXIT.usage);

/** The version this work builds on: the lock file's, or without one, the last this computer got or sent. */
const baseOf = (w: Work) => lockedVersion(w) ?? (w.state.version || undefined);

async function readChanges(ctx: Context, w: Work, flags: AssetsFlags): Promise<Sending> {
  // Folders that are complete replace whatever is there: without Git, they go on top of the newest version.
  const base = flags.complete && !inGit(w) ? lockedVersion(w) : baseOf(w);
  const disk = await readFolders(ctx, w, flags);
  assertNoLfs(disk);
  if (disk.size === 0 && w.state.syncedPaths().length === 0) throw noFiles(w.p);
  const change = flags.complete ? completeFolders(w.p, disk) : changesHere(w.p, disk, w.state);
  return { ...w, disk, change: { ...(inGit(w) ? { git: true } : {}), ...(base === undefined ? {} : { based_on: base }), ...change }, theirs: new Map() };
}

/** Lists what is about to be sent, compared with what this computer had. */
function showChanges(ctx: Context, s: Sending): void {
  if (s.change.replace) return;
  show(ctx, s.change.files.filter((f) => s.state.synced(f.path) === undefined).map((f) => f.path), "+");
  show(ctx, s.change.files.filter((f) => s.state.synced(f.path) !== undefined).map((f) => f.path), "~");
  show(ctx, s.change.removed.map((f) => f.path), "-");
}

/** Makes a version. Exwave may miss some contents: these are sent from this disk first. */
async function make(ctx: Context, store: AssetStore, w: Work, change: Change, flags: AssetsFlags, disk?: Map<string, DiskFile>): Promise<{ version: Version; sent: AssetFile[] }> {
  const words = { ...originOf(w.p, w.repo, ctx.env), ...(flags.message ? { message: flags.message } : {}), ...(flags.name === undefined ? {} : { name: flags.name }) };
  const bar = progress(ctx);
  const made = store.register(change, words, sourceOf(w, disk), bar.start).finally(bar.stop);
  return flags.name === undefined ? made : forAdmins(ctx, "name a version", " Run the command without --name.", made);
}

const sayMade = (ctx: Context, version: Version, sent: AssetFile[]) =>
  ui(ctx.out).ok(`Version ${called(version)} is in Exwave: ${count(version.file_count)}, ${sent.length > 0 ? `${count(sent.length)} sent (${formatBytes(total(sent))})` : "nothing new to send"}`);

/** Makes the version, then brings this disk in step with what the person chose. */
async function send(ctx: Context, store: AssetStore, s: Sending, flags: AssetsFlags): Promise<{ version: Version; sent: AssetFile[] }> {
  const { state, p } = s;
  const u = ui(ctx.out);
  const { version, sent } = await settled(ctx, s, HERE, { force: flags.force, ask: !flags.yes }, () => make(ctx, store, s, s.change, flags, s.disk));
  showChanges(ctx, s);
  markSent(state, s.change, s.disk);
  state.save();
  await placeTheirs(ctx, store, s);
  // The lock file can name a version that was not pulled here, such as after a git pull.
  let behind = !s.change.replace && version.number !== state.version && s.change.based_on !== (state.version || undefined);
  if (behind && version.file_count === s.disk.size) {
    const files = await store.versionFiles(version.number);
    behind = files.some((f) => s.disk.get(f.path)?.sha256 !== f.sha256);
  }
  if (!behind) state.version = version.number;
  state.save();
  sayMade(ctx, version, sent);
  if (lock(s, version.number)) u.line(`Commit ${p.lockName}: it names the version that goes with your code.`);
  if (behind) u.line(`It has files that are not on this computer yet. Get them with ${u.c.code("exwave assets pull")}`);
  return { version, sent };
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

/** Git carries the version with the code. */
const inGit = (w: Work) => w.repo !== undefined && ownGame(w.p.config);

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
  assertFlags(flags);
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
    const missing = storage ? (await settled(ctx, s, HERE, { force: flags.force, ask: false }, () => store.compare(s.change))).to_send : { files: files.length, bytes: total(files) };
    if (ctx.out.json) return printJson(ctx.out, { files: s.disk.size, to_send: missing, dry_run: true });
    showChanges(ctx, s);
    return u.info(`Would send ${count(missing.files)} (${formatBytes(missing.bytes)}). Nothing was changed.`);
  }
  await ensureStorage(ctx, p.config, store, flags);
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

/** The version in the lock file. In a Git conflict there are two, and Exwave joins them: this never picks one. */
function lockedVersion(w: Work): number | undefined {
  const { version, conflict } = lockOf(w);
  if (conflict) throw new CliError(`Git has a conflict in ${w.p.lockName}: it names versions ${conflict.ours} and ${conflict.theirs}. Join them with: exwave assets merge`, EXIT.conflict);
  return version;
}

async function pull(ctx: Context, ref: string | undefined, flags: AssetsFlags): Promise<void> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project && ctx.env.EXWAVE_API_KEY && config.platform) return pullGameFiles(ctx, config, undefined, await openStore(ctx, config, flags), ref, flags);
  const p = requireAssets(ctx, flags);
  const w = start(ctx, p);
  const store = await openStore(ctx, p.config, flags);
  const locked = ref === undefined || (ref === "latest" && inGit(w)) ? lockedVersion(w) : undefined;
  if (ref && locked !== undefined) {
    throw new UsageError(`In a Git repository, ${p.lockName} says which version the project uses: ${locked}. Get it with exwave assets pull. To bring in another one, find its number with exwave assets ls --versions, then run exwave assets merge <number>.`);
  }
  const asked = ref ?? locked?.toString() ?? "latest";
  let version: Version;
  try {
    version = await store.version(asked);
  } catch (e) {
    if (e instanceof CliError && e.exitCode === EXIT.forbidden) return pullGameFiles(ctx, p.config, p, store, asked === "latest" ? undefined : asked, flags);
    if (asked === "latest" && e instanceof CliError && e.apiError?.code === "version_not_found") throw new CliError(inGit(w) ? `${p.lockName} is not in this repository yet, so there is no version to get. Send your files with: exwave assets push` : "Nothing was pushed for this game yet. Send your files with: exwave assets push", EXIT.notFound);
    throw e;
  }
  const { number } = version;
  await checkGitignore(ctx, w, flags);
  await getVersion(ctx, w, store, number, flags);
}

/** `assets merge`: Exwave joins two versions, and this gets the result. */
async function merge(ctx: Context, ref: string | undefined, flags: AssetsFlags): Promise<void> {
  const p = requireAssets(ctx, flags);
  const w = start(ctx, p);
  const { version, conflict } = lockOf(w);
  if (!inGit(w)) throw new UsageError("exwave assets merge is for a project in a Git repository. Get the newest version with: exwave assets pull latest");
  if (conflict && ref) throw new UsageError(`Git has a conflict in ${p.lockName}. Join its two versions first: exwave assets merge`);
  if (!conflict && !ref) throw new UsageError(`Git has no conflict in ${p.lockName}. To bring another version into the project, name it: exwave assets merge 42`);
  if (!conflict && version === undefined) throw new UsageError(`${p.lockName} names no version yet. Get one with: exwave assets pull ${ref}`);
  const store = await openStore(ctx, p.config, flags);
  const base = conflict?.ours ?? version!;
  const other = conflict?.theirs ?? (await store.version(ref!)).number;
  const both = `version ${base} and version ${other}`;
  const o: Outgoing = { change: { git: true, based_on: base, merge: other, ...(conflict?.base === undefined ? {} : { merge_base: conflict.base }), files: [], removed: [] }, theirs: new Map() };
  const sides = versions(`version ${base}`, `version ${other}`, (some) => `Nothing was changed: ${both} changed the same files. ${some}. Run exwave assets merge in a terminal to choose, or pass --force to keep version ${base}'s.`);
  ui(ctx.out).info(`Joining ${both}`);
  const made = await settled(ctx, o, sides, { force: flags.force, ask: !flags.yes }, () => make(ctx, store, w, o.change, flags));
  sayMade(ctx, made.version, made.sent);
  // First the number: when the download stops, exwave assets pull goes on with it.
  lock(w, made.version.number);
  await getVersion(ctx, w, store, made.version.number, { ...flags, force: false });
  ui(ctx.out).line(conflict ? `Run git add ${p.lockName}, then finish what you were doing in Git.` : `Commit ${p.lockName}: it names the version that goes with your code.`);
}

/** Brings the folders and the lock file to a version. */
async function getVersion(ctx: Context, w: Work, store: AssetStore, number: number, flags: AssetsFlags): Promise<void> {
  const { p } = w;
  const listed = (await store.versionFiles(number)).map(({ path, sha256, size }) => ({ path, sha256, size }));
  ui(ctx.out).info(`Getting version ${number} from ${targetName(p.config)}`);
  const r = await sync(ctx, w, async () => store, listed, { force: flags.force });
  w.state.version = number;
  w.state.save();
  showSync(ctx, r, listed.length);
  if (lock(w, number)) ui(ctx.out).ok(`${p.lockName} now names version ${number}`);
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
    await ensureStorage(ctx, p.config, await openStore(ctx, p.config, flags), flags);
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

/** `exwave assets add|tag|push|pull|merge|ls`. */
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
    case "merge":
      atMost(1);
      return merge(ctx, first, flags);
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
  /** Which version is live afterwards. Nothing after a dry run. */
  run(): Promise<{ version: number; changed: boolean } | undefined>;
}

/** A run on GitHub: Exwave named the environment, and GitHub's token signs in. */
export interface GithubTarget {
  config: Config;
  client: ApiClient;
}

const UNDOES = "Somebody changed this since your last deploy, and this deploy undoes it:";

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
 * The assets part of `exwave deploy`. Sends what changed here, compares with what is live, says
 * who gets which files, and asks; `run` then makes them live in one step.
 */
export async function prepareAssetsDeploy(ctx: Context, flags: AssetsFlags, github?: GithubTarget): Promise<AssetsDeployment> {
  if (!flags.dryRun && !github) await firstFolder(ctx, flags, true);
  const p = github ? withFolders(assetsProject(github.config)) : requireAssets(ctx, flags);
  const w = start(ctx, p);
  if (!flags.dryRun) await checkGitignore(ctx, w, flags);
  const store = github ? new AssetStore(github.client, github.config.platform!, ctx.fetch, ctx.sleep) : await openStore(ctx, p.config, flags);
  // Without the folders there is only what the project says: the same as on a build machine.
  const build = Boolean(github || ctx.env.CI) || hasNoFolders(p, w.state);
  const s = build ? undefined : await readChanges(ctx, w, flags);
  if (!flags.dryRun) await ensureStorage(ctx, p.config, store, flags);
  else if (!(await store.storage())) throw new CliError("This game does not use Asset Storage yet, so there is nothing live to compare with. To see what would be sent: exwave assets push --dry-run", EXIT.notFound);
  const unsent = s && (s.change.files.length + s.change.removed.length > 0 || s.change.replace !== undefined || flags.name !== undefined);
  if (unsent && !flags.dryRun) await send(ctx, store, s, flags);
  w.state.save();

  // In a project with Git, and on a build machine: what the project names, on top of what is live.
  const onLive = build || inGit(w);
  const base = baseOf(w);
  let change: Change | undefined;
  if (onLive) {
    const { disk, left } = build ? await withoutLfs(store, w, await readFolders(ctx, w, flags), flags.complete === true) : { disk: new Map<string, DiskFile>(), left: new Set<string>() };
    const top = build ? without(left, buildChanges(p, disk, w.state, flags.complete === true)) : unsent && flags.dryRun ? withoutWas(s.change) : { files: [], removed: [] };
    const commit = lockedVersion(w);
    change = { ...top, based_on: "live", ...(commit === undefined ? {} : { commit_version: commit }) };
  } else if (unsent && flags.dryRun) change = s.change;
  else if (base === undefined) throw noFiles(p);
  return deployment(ctx, w, store, change ?? base!, build || flags.dryRun ? flags : { ...flags, name: undefined }, Boolean(github));
}

const without = (paths: Set<string>, change: Change): Change => ({ ...change, files: change.files.filter((f) => !paths.has(f.path)) });
const withoutWas = ({ files, removed, replace }: Change): Change => ({ files: files.map(({ path, sha256, size }) => ({ path, sha256, size })), removed: removed.map(({ path }) => ({ path })), ...(replace ? { replace } : {}) });

/** `what` goes live: a version as it is, or changes on top of what is live. */
async function deployment(ctx: Context, w: Work, store: AssetStore, what: Change | number, flags: AssetsFlags, github: boolean): Promise<AssetsDeployment> {
  const u = ui(ctx.out);
  const { p } = w;
  const settings = settingsOf(p.config);
  const o: Outgoing | undefined = typeof what === "number" ? undefined : { change: what, theirs: new Map() };
  const commit_version = o?.change.commit_version;
  const onLive = o?.change.based_on === "live";
  const live = <T>(work: Promise<T>) => forAdmins(ctx, "make files live", ` ${typeof what === "number" || commit_version !== undefined ? `Version ${commit_version ?? what} is in Exwave: ask one of them to run exwave deploy assets.` : "Send your files for the team with: exwave assets push"}`, work);

  // A push can't choose: a person does, on a computer, with this branch.
  const pass = (flag: string) => (github ? `run exwave deploy assets ${flag} on your computer, on this branch` : `pass ${flag}`);

  let number: number | null | undefined;
  const liveSides = versions("the live version", "your project", (some, n) =>
    `Nothing was deployed: ${n === 1 ? "a file was" : "files were"} made live outside your project, and your project changes ${n === 1 ? "it" : "them"} too. ${some}. To bring the live files into your project, run exwave assets merge ${number ?? "with the number of the live version"} on your computer and commit ${p.lockName}. To replace them with your project's, ${pass("--force")}.`, true);
  const settle = async <T>(ask: boolean, work: () => Promise<T>): Promise<T> => {
    if (!o) return work();
    if (!onLive) return settled(ctx, o, HERE, { force: flags.force, ask: false }, work);
    return settled(ctx, o, liveSides, { force: flags.force, ask }, async () => {
      try {
        return await work();
      } catch (e) {
        if (e instanceof CliError && e.apiError?.code === "files_changed") number = (await store.version("live")).number;
        throw e;
      }
    });
  };
  const compare = async (): Promise<Comparison> => {
    const c = await settle(!flags.yes && !flags.dryRun, () => live(store.compare({ ...(o ? o.change : { version: what as number }), ...settings })));
    if (onLive && c.files.total === 0 && !c.live?.version) throw noFiles(p);
    return c;
  };

  if (flags.dryRun) {
    const c = await compare();
    if (ctx.out.json) printJson(ctx.out, { ...c, dry_run: true });
    else if (!c.changed) u.ok(`These files are already live: ${count(c.files.total)}`);
    else {
      showComparison(ctx, c);
      if (c.kept_live) u.line(c.kept_live.message);
      if (c.undoes?.length) u.warn(UNDOES);
      for (const x of c.undoes ?? []) u.line(x.message);
      u.info(`Would send ${count(c.to_send.files)} (${formatBytes(c.to_send.bytes)}). Nothing was changed.`);
    }
    return { run: async () => undefined };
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
        throw new CliError(`Nothing was deployed, because it undoes what somebody changed since your last deploy: ${c.undoes.map((x) => x.message).join("; ")}. To keep it, make the same change in your project. To undo it, ${pass("--undo-changes")}.`, EXIT.conflict);
      }
      if (!(await ctx.prompt.confirm("Undo these changes?", false))) throw new CliError(`Cancelled: nothing was deployed. To keep the changes, make them in your project too.`, EXIT.error);
    }
    undo = true;
  };
  const compareAndAsk = async (): Promise<Comparison> => {
    const c = await compare();
    if (c.changed) showComparison(ctx, c);
    if (c.kept_live) u.line(c.kept_live.message);
    if (!c.changed) return c;
    await askToUndo(c);
    if (flags.yes) return c;
    if (!ctx.prompt) throw new UsageError("Pass --yes to make these files live without a question.");
    if (!(await ctx.prompt.confirm(`Make these files live for ${targetName(p.config)}?`))) throw new CliError("Cancelled: nothing was deployed.", EXIT.error);
    return c;
  };

  let compared = await compareAndAsk();
  return {
    async run() {
      const done = (version: number, changed: boolean, id?: string) => {
        if (ctx.out.json) printJson(ctx.out, { version, changed, deployment: id ?? null, files: compared.files });
        else u.ok(`Assets version ${version} is ${changed ? "" : "already "}live: ${count(compared.files.total)}`);
        return { version, changed };
      };
      for (let round = 0; ; round++) {
        const same = !compared.changed && flags.name === undefined && (onLive || compared.live?.version === what) ? compared.live?.version : undefined;
        // Also when nothing changes: Exwave has to know which of the project's versions is live.
        if (same && commit_version === undefined) return done(same, false);
        let version = same || (typeof what === "number" ? what : undefined);
        if (!version) {
          const made = await settle(!flags.yes, () => make(ctx, store, w, o!.change, flags));
          if (made.version.number !== commit_version) sayMade(ctx, made.version, made.sent);
          version = made.version.number;
        }
        try {
          const { message, ...words } = { commit: settingsCommit(p, w.repo), ...originOf(p, w.repo, ctx.env), ...(flags.message ? { message: flags.message } : {}) } as Origin;
          const d = await live(store.deploy({ version, ...settings, expected_live: compared.live?.id ?? null, ...(undo ? { undo_changes: true as const } : {}), ...(commit_version === undefined ? {} : { commit_version }), ...words }));
          return done(d.version, compared.changed, d.id);
        } catch (e) {
          const code = e instanceof CliError ? e.apiError?.code : undefined;
          if ((code !== "live_changed" && code !== "undoes_changes") || round === 2) throw e;
          u.warn("Something was changed in the meantime. Here is the new comparison:");
          compared = await compareAndAsk();
        }
      }
    },
  };
}
