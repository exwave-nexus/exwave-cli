import { randomUUID } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type AssetFile, DEFAULT_MANIFEST, hashFile, manifestDigest, readManifest, scanFolder, writeManifest } from "../assets/manifest.js";
import { AssetStore, type AssetVersion, eachOf, PLAYER_RULES } from "../assets/store.js";
import { ApiClient } from "../client.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { gitDescribe } from "../git.js";
import { printJson, table } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { targetName, type TaskFlags } from "./target.js";

export const ASSETS_HELP = `exwave assets: game files in versions, downloaded by players

  assets push                      Upload new and changed files of the assets folder, and write
                                   the manifest (${DEFAULT_MANIFEST}): commit it
  assets publish <version>         Make the manifest's files the live version, under this name.
                                   An already published name goes live again, as it was (rollback)
  assets pull [version]            Download the manifest's files into the folder, or a published version's
  assets ls [version]              The manifest's files and their state here, or a version's files
  assets ls --versions             Published versions, and which one is live

Flags:
  --folder <path>                  The assets folder, when ${PROJECT_FILE} has none yet: saved there
  --location fr|eu                 push: where to keep files, the first time (it cannot change later)
  --dry-run                        push: say what would be uploaded, upload nothing
  --force                          pull: replace files that changed here
  --yes                            Do not ask

Files are stored once per content, so a push sends only what changed. Every player of the
game can read pushed files. Hidden files and Unity's .meta files are left out.
One command per API operation (files, rules, usage): exwave api assets --help`;

export interface AssetsFlags extends TaskFlags {
  folder?: string;
  location?: string;
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  versions?: boolean;
}

const LOCATIONS = [
  { id: "eu", label: "European Union", hint: "eu" },
  { id: "fr", label: "France", hint: "fr" },
];
const WORKERS = 6;
/** One PUT per file, the most S3-compatible storage takes. */
const MAX_FILE_BYTES = 5 * 1024 ** 3;
const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;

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
const total = (files: AssetFile[]) => files.reduce((sum, f) => sum + f.size, 0);

function assertVersionName(name: string): string {
  if (!VERSION_NAME.test(name)) throw new UsageError(`"${name}" cannot be a version name: use letters, digits and . _ + - (at most 100, starting with a letter or digit).`);
  return name;
}

interface Project {
  config: Config;
  folder: string;
  manifest: string;
}

/** The assets folder and manifest from exwave.toml. Without an [assets] section, `--folder` or the answer to a question adds one. */
async function assetsProject(ctx: Context, flags: AssetsFlags): Promise<Project> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project) throw new CliError(`No ${PROJECT_FILE} here. Run exwave init first: it links this folder to your game.`, EXIT.usage);
  let folder = config.project.assets?.folder;
  if (folder && flags.folder) throw new UsageError(`${PROJECT_FILE} already sets the assets folder (${folder}). Change it there.`);
  if (!folder) {
    folder = flags.folder;
    if (!folder) {
      if (!ctx.prompt) throw new UsageError(`${PROJECT_FILE} has no assets folder. Pass --folder <path>, or add [assets] with folder = "…" to it.`);
      folder = await ctx.prompt.text("Which folder holds the files players download?", {
        initial: config.project.engine === "unity" ? "Assets/Remote" : "assets",
        validate: (v) => (existsSync(join(config.root, v)) ? undefined : "There is no such folder here."),
      });
    }
    folder = folder.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!existsSync(join(config.root, folder))) throw new CliError(`There is no folder ${folder} in ${config.root}.`, EXIT.usage);
    if (config.project.assets) throw new UsageError(`Add folder = ${JSON.stringify(folder)} to [assets] in ${PROJECT_FILE}.`);
    if (!flags.dryRun) {
      const file = join(config.root, PROJECT_FILE);
      writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n\n[assets]\nfolder = ${JSON.stringify(folder)}\n`);
      ui(ctx.out).ok(`Added [assets] to ${PROJECT_FILE}`);
    }
  }
  return { config, folder: join(config.root, folder), manifest: join(config.root, config.project.assets?.manifest ?? DEFAULT_MANIFEST) };
}

async function openStore(ctx: Context, config: Config, flags: AssetsFlags): Promise<AssetStore> {
  await bindRemote(ctx, config, flags);
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY (assets: write).", EXIT.auth);
  const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  return new AssetStore(client, config.platform!, ctx.fetch, ctx.sleep);
}

export interface PushResult {
  files: AssetFile[];
  uploaded: number;
  uploaded_bytes: number;
}

async function pushFiles(ctx: Context, p: Project, store: AssetStore, flags: AssetsFlags): Promise<PushResult> {
  const u = ui(ctx.out);
  if (!existsSync(p.folder) || !statSync(p.folder).isDirectory()) throw new CliError(`There is no assets folder at ${p.folder}. Check [assets] folder in ${PROJECT_FILE}.`, EXIT.usage);
  const skipped: string[] = [];
  const reading = u.spinner("Reading the assets folder");
  const files = await scanFolder(p.folder, skipped).finally(() => reading.stop());
  for (const path of skipped) u.warn(`Left out ${path}: it is a link, not a file.`);
  if (files.length === 0) throw new CliError(`${relative(ctx.cwd, p.folder) || p.folder} has no files to push.`, EXIT.usage);
  const large = files.find((f) => f.size > MAX_FILE_BYTES);
  if (large) throw new CliError(`${large.path} is ${formatBytes(large.size)}: a file can be 5 GiB at most.`, EXIT.usage);

  let storage = await store.storage();
  if (!storage && !flags.dryRun) {
    let location = flags.location;
    if (location && !LOCATIONS.some((l) => l.id === location)) throw new UsageError(`--location must be fr or eu, not "${location}".`);
    if (!location) {
      if (!ctx.prompt) throw new UsageError("This game does not use Asset Storage yet. Pass --location fr or --location eu to turn it on; the location cannot change later.");
      location = LOCATIONS[await ctx.prompt.select("Where should this game's files live? It cannot change later.", LOCATIONS)]!.id;
    }
    storage = await store.enable(location);
    u.ok(`Turned on Asset Storage (${LOCATIONS.find((l) => l.id === location)!.label})`);
  }

  const stored = storage ? await store.objects() : new Set<string>();
  // Two files with the same content are one upload.
  const missing = [...new Map(files.filter((f) => !stored.has(f.sha256)).map((f) => [f.sha256, f])).values()];
  const bytes = total(missing);
  const result = { files, uploaded: missing.length, uploaded_bytes: bytes };
  if (flags.dryRun) {
    for (const f of missing) ctx.out.err(`  ${f.path}  ${u.c.dim(formatBytes(f.size))}`);
    u.info(`Would upload ${count(missing.length)} (${formatBytes(bytes)}) of ${files.length}. Nothing was changed.`);
    return result;
  }
  if (missing.length > 0) {
    if (storage!.access_mode !== "read_write") throw new CliError("This game's Asset Storage is read-only. Check its billing in Nexus.", EXIT.conflict);
    if (storage!.quota_bytes === 0) throw new CliError(`This game has no plan, so it has no storage. Choose one in Nexus: ${ctx.nexusUrl}`, EXIT.conflict);
    const free = storage!.quota_bytes - storage!.used_bytes - storage!.reserved_bytes;
    if (bytes > free) {
      throw new CliError(`Not enough space: this push needs ${formatBytes(bytes)} and the game has ${formatBytes(Math.max(0, free))} left of ${formatBytes(storage!.quota_bytes)}. Nothing was uploaded.`, EXIT.conflict);
    }
    let sent = 0;
    let done = 0;
    const text = () => `Uploading ${done}/${missing.length} (${formatBytes(sent)} of ${formatBytes(bytes)})`;
    const spin = u.spinner(text());
    try {
      await eachOf(missing, WORKERS, async (f) => {
        await store.putObject(join(p.folder, f.path), f);
        sent += f.size;
        done++;
        spin.update(text());
      });
    } catch (e) {
      spin.fail(`Stopped after ${done} of ${count(missing.length)}. Run it again to carry on: uploaded files are kept.`);
      throw e;
    }
    spin.ok(`Uploaded ${count(missing.length)} (${formatBytes(bytes)}); ${files.length - missing.length} already there`);
  } else u.ok(`Nothing to upload: all ${count(files.length)} are already there`);
  const name = relative(p.config.root, p.manifest);
  if (writeManifest(p.manifest, files)) u.ok(`Wrote ${name}: commit it`);
  return result;
}

/** Makes a version live. Its files must be stored already. */
async function goLive(ctx: Context, store: AssetStore, version: AssetVersion, isNew: boolean): Promise<void> {
  const u = ui(ctx.out);
  const stored = await store.objects();
  const missing = version.files.filter((f) => !stored.has(f.sha256));
  if (missing.length > 0) {
    throw new CliError(
      `${count(missing.length)} of ${version.version} ${missing.length === 1 ? "is" : "are"} not stored (${missing.slice(0, 3).map((f) => f.path).join(", ")}${missing.length > 3 ? ", …" : ""}). Run exwave assets push with them first.`,
      EXIT.conflict,
    );
  }
  if (isNew) await store.putVersion(version);
  const rules = await store.openToPlayers();
  if (rules.created.length > 0) u.ok("Every player of the game can now read published files");
  if (rules.blocked.length > 0) {
    u.warn(`One of your access rules overlaps ${rules.blocked.join(" and ")}, so players may not be able to read published files. Let every player read ${PLAYER_RULES.join(" and ")} (exwave api assets rules list).`);
  }
  await store.putLive({ ...version, published_at: new Date().toISOString() });
}

async function push(ctx: Context, flags: AssetsFlags): Promise<void> {
  const p = await assetsProject(ctx, flags);
  const store = await openStore(ctx, p.config, flags);
  ui(ctx.out).info(`Pushing assets to ${targetName(p.config)}`);
  const r = await pushFiles(ctx, p, store, flags);
  if (ctx.out.json) printJson(ctx.out, { files: r.files.length, bytes: total(r.files), uploaded: r.uploaded, uploaded_bytes: r.uploaded_bytes, dry_run: Boolean(flags.dryRun), manifest: p.manifest });
  else if (!flags.dryRun) ui(ctx.out).line(`Players get it with: ${ui(ctx.out).c.code("exwave assets publish <version>")}`);
}

async function publish(ctx: Context, name: string | undefined, flags: AssetsFlags): Promise<void> {
  const u = ui(ctx.out);
  const p = await assetsProject(ctx, flags);
  const described = gitDescribe(p.config.root)?.name.replaceAll("/", "-");
  if (!name) {
    if (!ctx.prompt) throw new UsageError("Name the version: exwave assets publish <version>, such as v1.4.");
    name = await ctx.prompt.text("Name of this version", { initial: described, validate: (v) => (VERSION_NAME.test(v) ? undefined : "Letters, digits and . _ + -") });
  }
  assertVersionName(name);
  const files = readManifest(p.manifest);
  const store = await openStore(ctx, p.config, flags);
  u.info(`Publishing to ${targetName(p.config)}`);
  const published = await store.version(name);
  if (!published && !files) throw new CliError(`There is no ${relative(p.config.root, p.manifest)} yet. Run exwave assets push first.`, EXIT.usage);
  if (published && files && manifestDigest(files) !== manifestDigest(published.files) && !flags.yes) {
    const question = `${name} was already published on ${published.published_at.slice(0, 10)} with other files than your manifest. Make it live again as it was?`;
    if (!ctx.prompt) throw new UsageError(`${question} Pass --yes for that, or another version name to publish your manifest.`);
    if (!(await ctx.prompt.confirm(question))) throw new CliError("Cancelled. Pick another version name to publish your manifest.", EXIT.error);
  }
  const version: AssetVersion = published ?? { format: 1, version: name, published_at: new Date().toISOString(), files: files! };
  await goLive(ctx, store, version, !published);
  if (ctx.out.json) printJson(ctx.out, { version: name, files: version.files.length, bytes: total(version.files), republished: Boolean(published) });
  else u.ok(`${name} is live${published ? " again" : ""}: ${count(version.files.length)}, ${formatBytes(total(version.files))}`);
}

async function pull(ctx: Context, name: string | undefined, flags: AssetsFlags): Promise<void> {
  const u = ui(ctx.out);
  const p = await assetsProject(ctx, flags);
  const store = await openStore(ctx, p.config, flags);
  let files: AssetFile[] | undefined;
  if (name) {
    files = (await store.version(assertVersionName(name)))?.files;
    if (!files) throw new CliError(`No published version ${name}. List them with: exwave assets ls --versions`, EXIT.notFound);
  } else {
    files = readManifest(p.manifest);
    if (!files) throw new CliError(`There is no ${relative(p.config.root, p.manifest)} here. Name a published version: exwave assets pull <version>`, EXIT.usage);
  }
  u.info(`Pulling assets from ${targetName(p.config)}`);
  const wanted: AssetFile[] = [];
  const changed: AssetFile[] = [];
  for (const f of files) {
    const file = join(p.folder, f.path);
    if (!existsSync(file)) wanted.push(f);
    else if (!statSync(file).isFile()) throw new CliError(`${file} is in the way: ${f.path} is a file in the manifest.`, EXIT.conflict);
    else if (statSync(file).size !== f.size || (await hashFile(file)) !== f.sha256) changed.push(f);
  }
  if (changed.length > 0 && !flags.force) {
    for (const f of changed.slice(0, 10)) ctx.out.err(`  ${f.path}`);
    if (changed.length > 10) ctx.out.err(`  … and ${changed.length - 10} more`);
    const question = `${count(changed.length)} here differ${changed.length === 1 ? "s" : ""}. Replace ${changed.length === 1 ? "it" : "them"}? The content here is lost unless it was pushed.`;
    if (!ctx.prompt) throw new CliError(`${question} Pass --force to replace, or exwave assets push to keep your changes.`, EXIT.conflict);
    if (!(await ctx.prompt.confirm(question))) throw new CliError("Cancelled: nothing was changed.", EXIT.error);
  }
  wanted.push(...changed);
  const bytes = total(wanted);
  if (wanted.length > 0) {
    let done = 0;
    const text = () => `Downloading ${done}/${wanted.length} (${formatBytes(bytes)})`;
    const spin = u.spinner(text());
    try {
      await eachOf(wanted, WORKERS, async (f) => {
        await downloadTo(store, f, join(p.folder, f.path));
        done++;
        spin.update(text());
      });
    } catch (e) {
      spin.fail(`Stopped after ${done} of ${count(wanted.length)}. Run it again to carry on.`);
      throw e;
    }
    spin.ok(`Downloaded ${count(wanted.length)} (${formatBytes(bytes)})`);
  } else u.ok(`Nothing to download: all ${count(files.length)} are already here`);
  if (name && writeManifest(p.manifest, files)) u.ok(`${relative(p.config.root, p.manifest)} now lists ${name}`);
  if (ctx.out.json) printJson(ctx.out, { files: files.length, downloaded: wanted.length, downloaded_bytes: bytes });
}

/** Downloads next to the target first, so an interrupted pull never leaves half a file. */
async function downloadTo(store: AssetStore, asset: AssetFile, file: string): Promise<void> {
  mkdirSync(dirname(file), { recursive: true });
  const part = join(dirname(file), `.${asset.sha256.slice(0, 16)}-${randomUUID().slice(0, 8)}.part`);
  const fd = openSync(part, "w");
  let open = true;
  try {
    let at = 0;
    await store.download(
      asset,
      (chunk) => {
        for (let sent = 0; sent < chunk.byteLength; ) sent += writeSync(fd, chunk, sent, chunk.byteLength - sent, at + sent);
        at += chunk.byteLength;
      },
      () => {
        ftruncateSync(fd, 0);
        at = 0;
      },
    );
    closeSync(fd);
    open = false;
    renameSync(part, file);
  } catch (e) {
    if (open) closeSync(fd);
    rmSync(part, { force: true });
    throw e;
  }
}

async function ls(ctx: Context, name: string | undefined, flags: AssetsFlags): Promise<void> {
  const { out } = ctx;
  const p = await assetsProject(ctx, flags);
  if (flags.versions) {
    const store = await openStore(ctx, p.config, flags);
    const [versions, live] = (await store.storage()) ? await Promise.all([store.versions(), store.live()]) : [[], undefined];
    if (out.json) return printJson(out, { live: live?.version ?? null, data: versions });
    if (versions.length === 0) return out.err("No version published yet. Publish one with: exwave assets publish <version>");
    for (const line of table([["VERSION", "PUBLISHED", ""], ...versions.map((v) => [v.version, v.published_at.slice(0, 16).replace("T", " "), v.version === live?.version ? "live" : ""])])) out.out(line.trimEnd());
    return;
  }
  if (name) {
    const store = await openStore(ctx, p.config, flags);
    const version = await store.version(assertVersionName(name));
    if (!version) throw new CliError(`No published version ${name}. List them with: exwave assets ls --versions`, EXIT.notFound);
    if (out.json) return printJson(out, version);
    for (const line of table([["PATH", "SIZE"], ...version.files.map((f) => [f.path, formatBytes(f.size)])])) out.out(line);
    return;
  }
  const manifest = readManifest(p.manifest) ?? [];
  const local = existsSync(p.folder) ? await scanFolder(p.folder) : [];
  const here = new Map(local.map((f) => [f.path, f]));
  const rows = manifest.map((f) => {
    const l = here.get(f.path);
    here.delete(f.path);
    return { path: f.path, size: f.size, state: !l ? "missing here" : l.sha256 === f.sha256 ? "" : "changed" };
  });
  for (const f of here.values()) rows.push({ path: f.path, size: f.size, state: "not pushed" });
  rows.sort((a, b) => (a.path < b.path ? -1 : 1));
  if (out.json) return printJson(out, { data: rows.map((r) => ({ ...r, state: r.state || "pushed" })) });
  if (rows.length === 0) return out.err("No assets yet. Put files in the assets folder, then run exwave assets push.");
  for (const line of table([["PATH", "SIZE", ""], ...rows.map((r) => [r.path, formatBytes(r.size), r.state])])) out.out(line.trimEnd());
}

/** `exwave assets push|publish|pull|ls`. */
export async function assets(ctx: Context, argv: string[], flags: AssetsFlags): Promise<void> {
  const [command, name, ...more] = argv;
  if (more.length > 0 || (command === "push" && name)) throw new UsageError("Too many arguments. See: exwave assets --help");
  switch (command) {
    case "push":
      return push(ctx, flags);
    case "publish":
      return publish(ctx, name, flags);
    case "pull":
      return pull(ctx, name, flags);
    case "ls":
    case "list":
      return ls(ctx, name, flags);
    default:
      throw new UsageError(`Unknown command "exwave assets ${command ?? ""}". See: exwave assets --help`);
  }
}

/**
 * The assets part of `exwave deploy`: push, then make it live under `tag`, or a name from
 * Git. A name already taken by other files gets the content's hash added.
 */
export async function deployAssets(ctx: Context, flags: AssetsFlags & { tag?: string }): Promise<void> {
  const u = ui(ctx.out);
  if (flags.tag) assertVersionName(flags.tag);
  const p = await assetsProject(ctx, flags);
  const store = await openStore(ctx, p.config, flags);
  const { files } = await pushFiles(ctx, p, store, flags);
  const digest = manifestDigest(files);
  const live = await store.live();
  let name = live?.version;
  const unchanged = live !== undefined && manifestDigest(live.files) === digest && (!flags.tag || flags.tag === live.version);
  if (!unchanged) {
    const described = gitDescribe(p.config.root)?.name.replace(/[^A-Za-z0-9._+-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80);
    name = flags.tag ?? described ?? digest.slice(0, 12);
    let published = await store.version(name);
    if (published && manifestDigest(published.files) !== digest) {
      if (flags.tag) throw new CliError(`Assets version ${name} was already published with other files. Pass another --tag.`, EXIT.conflict);
      name = `${name}-${digest.slice(0, 8)}`;
      published = await store.version(name);
    }
    await goLive(ctx, store, published ?? { format: 1, version: name, published_at: new Date().toISOString(), files }, !published);
  }
  if (ctx.out.json) printJson(ctx.out, { version: name, files: files.length, bytes: total(files), changed: !unchanged });
  else u.ok(`Assets ${name} ${unchanged ? "already live" : "live"}: ${count(files.length)}, ${formatBytes(total(files))}`);
}
