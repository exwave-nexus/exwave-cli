import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { ApiClient } from "../client.js";
import { CliError, EXIT } from "../errors.js";
import type { Fetch } from "../http.js";
import { operation } from "../operations.js";
import { type AssetFile, checkFiles } from "./files.js";

export interface Storage {
  location: string;
  access_mode: string;
  quota_bytes: number;
  used_bytes: number;
}

/** What Git knows about a version. All optional: Git is. */
export interface Origin {
  branch?: string;
  commit?: string;
  message?: string;
  author?: string;
}

export interface Version extends Origin {
  number: number;
  name?: string | null;
  file_count: number;
  total_bytes: number;
  /** The version it builds on. */
  based_on?: number | null;
  /** Made on a Git branch: apart until the branch is merged. */
  on_branch?: boolean;
  live_in: string[];
  created_at: string;
}

/**
 * How commits changed the number in the lock file, the oldest first. Exwave works out what the
 * project gave up, such as in a Git revert. No `version` while Git has a conflict in the file.
 */
export interface LockHistory {
  version?: number;
  steps: { from: number; to: number }[];
}

/** What a push changes, on top of the newest version or of `based_on`. */
export interface Change {
  /** `was`: what this computer had before, null for nothing. Left out, the file counts whatever happened since. */
  files: (AssetFile & { was?: string | null })[];
  removed: { path: string; was?: string | null }[];
  /** Folders that are complete as sent. */
  replace?: string[];
  based_on?: number | "live";
  /** With "live": the version that the commit names. Exwave brings in what it changed since the last deploy from a commit. */
  commit_version?: number;
  /** A version of a Git branch that was merged. */
  merge?: number;
  lock_history?: LockHistory;
}

/** A file that a colleague changed since this computer last had it. */
export interface Conflict {
  path: string;
  change: "added" | "changed" | "removed";
  version: number;
  author: string | null;
  now: { sha256: string; size: number } | null;
  yours: { sha256: string; size: number } | null;
}

export interface VersionFile extends AssetFile {
  tags: string[];
  who: { text: string };
}

/** The part of exwave.toml that goes live with a version, as it is written there. */
export interface Settings {
  tags?: Record<string, unknown>;
  access?: Record<string, unknown>;
  envs?: Record<string, { access: Record<string, unknown> }>;
}

export interface Comparison {
  changed: boolean;
  /** `version` is null when only tags and rules were saved so far. */
  /** Null while the files are not a version yet. */
  version: number | null;
  live: { id: string; version: number | null; author?: string | null } | null;
  files: { total: number; added: number; changed: number; removed: number };
  to_send: { files: number; bytes: number };
  access: { effect: string; files: number; examples: string[]; message: string }[];
  /** What somebody else changed since the last deployment, and this one would undo. */
  undoes?: { files: number; examples: string[]; message: string }[];
  warnings: { code: string; message: string }[];
}

export interface Deployment {
  id: string;
  version: number;
}

interface Upload {
  method: string;
  url: string;
  headers: Record<string, string>;
}

/** Where the bytes of a content are on this computer, or undefined when they are not here. */
export type Source = (file: AssetFile) => Promise<string | undefined>;

export interface Progress {
  sent(file: AssetFile): void;
}

const WORKERS = 6;
/** The most contents one request takes. */
const BATCH = 100;
/** Links expire: ask for no more than can be sent in a while. */
const BATCH_BYTES = 2 * 1024 ** 3;

export const names = (files: { path: string }[], max = 3) =>
  `${files
    .slice(0, max)
    .map((f) => f.path)
    .join(", ")}${files.length > max ? ` and ${files.length - max} more` : ""}`;

const changedWhileSent = (file: AssetFile) => new CliError(`${file.path} changed while it was sent. Run the command again.`, EXIT.conflict);

/**
 * Streams a file to a signed URL and returns the status. Not fetch with a file blob: Bun
 * 1.3.13, which the standalone binary is built with, crashes on small ones over TLS.
 */
function sendFile(upload: Upload, from: string, file: AssetFile): Promise<number> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const request = upload.url.startsWith("https:") ? httpsRequest : httpRequest;
    const headers = Object.fromEntries(Object.entries(upload.headers).filter(([name]) => name.toLowerCase() !== "content-length"));
    const req = request(upload.url, { method: upload.method, headers: { ...headers, "content-length": file.size } }, (res) => {
      res.resume();
      res.on("error", reject);
      res.on("end", () => {
        const answered = () => resolve(res.statusCode ?? 0);
        // The storage can refuse a changed file before its end is seen here: say why first.
        if (size === file.size && !content.readableEnded) content.once("end", answered);
        else answered();
      });
    });
    const content = createReadStream(from);
    let size = 0;
    // Nothing for ten minutes: give up, and let the retry start again.
    req.setTimeout(600_000, () => req.destroy(new Error("no answer from the storage")));
    req.on("error", (e) => {
      content.destroy();
      reject(e);
    });
    content.on("error", (e) => req.destroy(e));
    content.on("data", (d) => {
      hash.update(d);
      size += d.length;
      if (size > file.size) {
        content.destroy();
        reject(changedWhileSent(file));
        req.destroy();
      }
    });
    content.on("end", () => {
      if (size === file.size && hash.digest("hex") === file.sha256) return;
      reject(changedWhileSent(file));
      req.destroy();
    });
    content.pipe(req);
  });
}

/** Runs `work` on every item, a few at a time, and stops at the first failure. */
export async function eachOf<T>(items: T[], workers: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(workers, items.length) }, async () => {
      while (next < items.length && !failed) {
        const item = items[next++]!;
        try {
          await work(item);
        } catch (e) {
          failed = true;
          throw e;
        }
      }
    }),
  );
}

/** One file per content: two files with the same content are sent once. */
const contentsOf = (files: AssetFile[]) => [...new Map(files.map((f) => [f.sha256, f])).values()];

function batches(files: AssetFile[]): AssetFile[][] {
  const all: AssetFile[][] = [];
  let bytes = 0;
  for (const f of files) {
    const last = all.at(-1);
    if (last && last.length < BATCH && bytes + f.size <= BATCH_BYTES) {
      last.push(f);
      bytes += f.size;
    } else {
      all.push([f]);
      bytes = f.size;
    }
  }
  return all;
}

/** Asset Storage's routes for versions. It decides; this only asks, sends and downloads. */
export class AssetStore {
  constructor(
    readonly client: ApiClient,
    private readonly platform: string,
    private readonly fetchImpl: Fetch,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  /** Set for a key made for game servers: it only reaches versions that were live, by path. */
  private game: { version: number; paths: Map<string, string>; known: Set<string> } | undefined;

  private get path() {
    return { platform: this.platform };
  }

  private post<T>(op: string, body: unknown, what: string): Promise<T> {
    // One key for every try: when an answer is lost, the next try gets it instead of making a second version.
    const headers = operation(op).headers.some((h) => h.name === "Idempotency-Key") ? { "Idempotency-Key": randomUUID() } : undefined;
    return this.retry(() => this.client.json<T>(op, { path: this.path, body, headers }, what));
  }

  /** Storage's state, or undefined when the game has not turned it on. */
  async storage(): Promise<Storage | undefined> {
    try {
      return await this.client.json<Storage>("get_asset_storage", { path: this.path }, "Reading Asset Storage");
    } catch (e) {
      if (e instanceof CliError && e.apiError?.code === "storage_not_enabled") return undefined;
      throw e;
    }
  }

  groups(): Promise<{ slug: string; name: string }[]> {
    return this.client.all<{ slug: string; name: string }>("listPlayerGroups", { path: this.path }, "Listing player groups");
  }

  enable(location: string): Promise<Storage> {
    return this.client.json<Storage>("enable_asset_storage", { path: this.path, body: { location } }, "Turning on Asset Storage");
  }

  /** Tries again after a network failure, a 429 or a 5xx: transfers are many and long. */
  private async retry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (e) {
        const again = e instanceof CliError && (e.exitCode === EXIT.unavailable || e.exitCode === EXIT.rateLimited);
        if (!again || attempt === 4) throw e;
        await this.sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }

  /** Runs one request to the storage and checks its status. The URL is signed: errors never print it. */
  private async transfer(what: string, send: () => Promise<number>): Promise<void> {
    let status: number;
    try {
      status = await send();
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`${what} failed: ${(e as Error).message}.`, EXIT.unavailable);
    }
    // 403: the link expired. The next try asks for a new one.
    if (status < 200 || status > 299) throw new CliError(`${what} failed: the storage answered ${status}.`, status >= 500 || status === 429 || status === 403 ? EXIT.unavailable : EXIT.error);
  }

  private async uploads(files: AssetFile[]): Promise<Map<string, Upload>> {
    const body = { contents: files.map(({ sha256, size }) => ({ sha256, size })) };
    const { data } = await this.post<{ data: { sha256: string; stored: boolean; upload: Upload | null }[] }>("sign_asset_content_uploads", body, "Preparing the upload");
    return new Map(data.flatMap((d) => (!d.stored && d.upload ? [[d.sha256, d.upload] as const] : [])));
  }

  /** Sends the contents Exwave does not have. Returns what was sent. */
  async send(files: AssetFile[], source: Source, progress?: Progress): Promise<AssetFile[]> {
    const sent: AssetFile[] = [];
    for (const batch of batches(contentsOf(files))) {
      const links = await this.uploads(batch);
      const wanted = batch.filter((f) => links.has(f.sha256));
      const from = new Map<string, string>();
      const nowhere: AssetFile[] = [];
      for (const f of wanted) {
        const file = await source(f);
        if (file) from.set(f.sha256, file);
        else nowhere.push(f);
      }
      if (nowhere.length > 0) {
        throw new CliError(
          `Exwave does not have ${names(nowhere)}, and ${nowhere.length === 1 ? "that version of it is" : "those versions of them are"} not on this computer. Run exwave assets push on the computer that has ${nowhere.length === 1 ? "it" : "them"}.`,
          EXIT.conflict,
        );
      }
      await eachOf(wanted, WORKERS, async (f) => {
        let link = links.get(f.sha256);
        await this.retry(async () => {
          link ??= (await this.uploads([f])).get(f.sha256);
          const upload = link;
          link = undefined;
          if (upload) await this.transfer(`Sending ${f.path}`, () => sendFile(upload, from.get(f.sha256)!, f));
        });
        progress?.sent(f);
      });
      if (wanted.length > 0) {
        const { data } = await this.post<{ data: { sha256: string; stored: boolean; error?: { code: string } }[] }>("complete_asset_contents", { sha256: wanted.map((f) => f.sha256) }, "Checking the upload");
        const refused = new Set(data.filter((d) => !d.stored).map((d) => d.sha256));
        const bad = wanted.filter((f) => refused.has(f.sha256));
        if (bad.length > 0) throw new CliError(`${names(bad)} did not arrive whole. Run the command again.`, EXIT.unavailable);
      }
      sent.push(...wanted);
    }
    return sent;
  }

  /**
   * Makes a version. Exwave says which contents it misses: these are sent first. When nothing
   * changes, it answers with the version it already has.
   */
  async register(change: Change, origin: Origin & { name?: string }, source: Source, progress?: (missing: { files: number }) => Progress): Promise<{ version: Version; sent: AssetFile[] }> {
    const body = { ...change, ...origin };
    const sent: AssetFile[] = [];
    for (let round = 0; ; round++) {
      try {
        const version = await this.post<Version>("create_asset_version", body, "Saving the version");
        return { version, sent };
      } catch (e) {
        if (!(e instanceof CliError) || e.apiError?.code !== "contents_missing" || round === 2) throw e;
        const { missing, missing_count } = e.apiError.details as { missing: AssetFile[]; missing_count: number };
        // It names the first thousand: for more, go through the whole list.
        const candidates = missing_count > missing.length ? change.files : missing;
        sent.push(...(await this.send(candidates, source, progress?.({ files: missing_count }))));
      }
    }
  }

  versions(limit?: number): Promise<Version[]> {
    return this.client.all<Version>("list_asset_versions", { path: this.path, query: { limit: String(Math.min(limit ?? 100, 100)) } }, "Listing versions", limit);
  }

  /** Before Asset Storage is turned on, there is nothing to get: says so, instead of the bare answer. */
  private async pushed<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (e) {
      if (e instanceof CliError && e.apiError?.code === "storage_not_enabled") throw new CliError("Nothing was pushed for this game yet. Send your files with: exwave assets push", EXIT.notFound);
      throw e;
    }
  }

  /** A version by its number or its name. */
  version(ref: string): Promise<Version> {
    return this.pushed(this.client.json<Version>("get_asset_version", { path: { ...this.path, version: ref } }, `Reading version ${ref}`));
  }

  async versionFiles(number: number): Promise<VersionFile[]> {
    const files = await this.client.all<VersionFile>("list_asset_version_files", { path: { ...this.path, version: String(number) }, query: { limit: "1000" } }, `Reading version ${number}`);
    checkFiles(files, `version ${number}`);
    return files;
  }

  compare(body: Settings & (Change | { version: number })): Promise<Comparison> {
    return this.post<Comparison>("preview_asset_deployment", body, "Comparing with the live version");
  }

  deploy(body: Settings & { version: number; expected_live: string | null; undo_changes?: true; commit_version?: number } & Origin): Promise<Deployment> {
    return this.client.json<Deployment>("create_asset_deployment", { path: this.path, body }, "Going live");
  }

  /**
   * The files of the live version, or of one that was live, for a game server. From then on
   * downloads use the routes for game files. `known` are the contents that came from Exwave.
   */
  async gameFiles(ref: string | undefined, known: Iterable<string>): Promise<{ version: number; files: AssetFile[] }> {
    const files: AssetFile[] = [];
    let version: number | undefined;
    let cursor: string | null | undefined;
    do {
      // Later pages keep to the first one's version, also when another goes live meanwhile.
      const query = { limit: "100", ...(version !== undefined ? { version: String(version) } : ref ? { version: ref } : {}), ...(cursor ? { cursor } : {}) };
      const page = await this.pushed(this.retry(() => this.client.json<{ version: number; data: AssetFile[]; next_cursor: string | null }>("list_game_files", { path: this.path, query }, "Listing the game's files")));
      version = page.version;
      files.push(...page.data.map(({ path, sha256, size }) => ({ path, sha256, size })));
      cursor = page.next_cursor;
    } while (cursor);
    checkFiles(files, `version ${version}`);
    this.game = { version, paths: new Map(files.map((f) => [f.sha256, f.path])), known: new Set(known) };
    return { version, files };
  }

  /** Download links by content. What Exwave does not have is left out. */
  private async links(files: AssetFile[]): Promise<Map<string, string>> {
    if (this.game) {
      const { version, paths } = this.game;
      const { data } = await this.post<{ data: { sha256?: string; url?: string }[] }>("sign_game_file_downloads", { version, paths: files.map((f) => paths.get(f.sha256)!) }, "Preparing the download");
      return new Map(data.flatMap((d) => (d.url && d.sha256 ? [[d.sha256, d.url] as const] : [])));
    }
    const { data } = await this.post<{ data: { sha256: string; url?: string; error?: { code: string } }[] }>("sign_asset_content_downloads", { sha256: files.map((f) => f.sha256) }, "Preparing the download");
    return new Map(data.flatMap((d) => (d.url ? [[d.sha256, d.url] as const] : [])));
  }

  /** Which of these contents Exwave has. */
  async stored(files: AssetFile[]): Promise<Set<string>> {
    if (this.game) return new Set([...this.game.known, ...this.game.paths.keys()]);
    const found = new Set<string>();
    for (const batch of batches(contentsOf(files))) for (const sha256 of (await this.links(batch)).keys()) found.add(sha256);
    return found;
  }

  /** Downloads each file to a temporary place, checks it, and hands it over. Returns the files Exwave does not have. */
  async download(files: AssetFile[], temp: () => string, done: (file: AssetFile, temp: string) => Promise<void>): Promise<AssetFile[]> {
    const nowhere: AssetFile[] = [];
    for (const batch of batches(files)) {
      const links = await this.links(contentsOf(batch));
      nowhere.push(...batch.filter((f) => !links.has(f.sha256)));
      await eachOf(
        batch.filter((f) => links.has(f.sha256)),
        WORKERS,
        async (f) => {
          let link: string | undefined = links.get(f.sha256);
          const what = `Downloading ${f.path}`;
          const to = temp();
          try {
            await this.retry(async () => {
              link ??= (await this.links([f])).get(f.sha256);
              const url = link;
              link = undefined;
              if (!url) throw new CliError(`${what} failed: Exwave does not have it any more.`, EXIT.notFound);
              let res!: Response;
              await this.transfer(what, async () => (res = await this.fetchImpl(url)).status);
              const hash = createHash("sha256");
              try {
                await pipeline(
                  res.body ? Readable.fromWeb(res.body as ReadableStream<Uint8Array>) : Readable.from([]),
                  new Transform({
                    transform(chunk: Buffer, _, next) {
                      hash.update(chunk);
                      next(null, chunk);
                    },
                  }),
                  createWriteStream(to),
                );
              } catch (e) {
                throw new CliError(`${what} failed: ${(e as Error).message}.`, EXIT.unavailable);
              }
              if (hash.digest("hex") !== f.sha256) throw new CliError(`${what} failed: it did not arrive whole.`, EXIT.unavailable);
            });
            await done(f, to);
          } finally {
            rmSync(to, { force: true });
          }
        },
      );
    }
    return nowhere;
  }
}
