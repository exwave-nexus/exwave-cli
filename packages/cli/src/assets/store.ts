import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ApiClient } from "../client.js";
import { CliError, EXIT } from "../errors.js";
import type { Fetch } from "../http.js";
import { type AssetFile, checkFiles } from "./manifest.js";

/**
 * Where asset versions live in a game's Asset Storage. Everything sits under one prefix,
 * apart from the files a studio or its players upload by path:
 *
 *   _exwave/assets/objects/<sha256>       a file's content, stored once
 *   _exwave/assets/versions/<name>.json   a published version, which never changes
 *   _exwave/assets/live.json              the version players get (a copy of it)
 *
 * Players may read objects/ and live.json, but not versions/.
 */
export const PREFIX = "_exwave/assets/";
export const OBJECTS = `${PREFIX}objects/`;
export const VERSIONS = `${PREFIX}versions/`;
export const LIVE = `${PREFIX}live.json`;
export const PLAYER_RULES = [`${OBJECTS}**`, LIVE];

export interface AssetVersion {
  format: 1;
  version: string;
  published_at: string;
  files: AssetFile[];
}

interface StoredFile {
  path: string;
  size: number;
  updated_at: string;
}

export interface Storage {
  location: string;
  access_mode: string;
  quota_bytes: number;
  used_bytes: number;
  reserved_bytes: number;
}

interface Download {
  path: string;
  url?: string;
  error?: { code: string };
}

interface Upload {
  method: string;
  url: string;
  headers: Record<string, string>;
}

const changed = (asset: AssetFile) => new CliError(`${asset.path} changed while it was uploading. Run exwave assets push again.`, EXIT.conflict);

/**
 * Streams a file to a signed URL and returns the status. Not fetch with a file blob: Bun
 * 1.3.13, which the standalone binary is built with, crashes on small ones over TLS.
 */
function sendFile(upload: Upload, file: string, asset: AssetFile): Promise<number> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const request = upload.url.startsWith("https:") ? httpsRequest : httpRequest;
    const req = request(upload.url, { method: upload.method, headers: { ...upload.headers, "content-length": asset.size } }, (res) => {
      res.resume();
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        // Never store other content under this hash.
        if (status < 300 && hash.digest("hex") !== asset.sha256) reject(changed(asset));
        else resolve(status);
      });
    });
    const content = createReadStream(file);
    // Nothing for ten minutes: give up, and let the retry start again.
    req.setTimeout(600_000, () => req.destroy(new Error("no answer from the storage")));
    req.on("error", (e) => {
      content.destroy();
      reject(e);
    });
    content.on("error", (e) => req.destroy(e));
    content.on("data", (d) => hash.update(d));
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

export class AssetStore {
  constructor(
    readonly client: ApiClient,
    private readonly platform: string,
    private readonly fetchImpl: Fetch,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  private get path() {
    return { platform: this.platform };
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

  async enable(location: string): Promise<Storage> {
    return this.client.json<Storage>("enable_asset_storage", { path: this.path, body: { location } }, "Turning on Asset Storage");
  }

  private list(prefix: string): Promise<StoredFile[]> {
    return this.client.all<StoredFile>("list_asset_files", { path: this.path, query: { prefix, limit: "1000" } }, "Listing stored files");
  }

  /** The hashes already stored. */
  async objects(): Promise<Set<string>> {
    return new Set((await this.list(OBJECTS)).map((f) => f.path.slice(OBJECTS.length)));
  }

  /** Published versions, newest first. */
  async versions(): Promise<{ version: string; published_at: string }[]> {
    return (await this.list(VERSIONS))
      .map((f) => ({ version: f.path.slice(VERSIONS.length).replace(/\.json$/, ""), published_at: f.updated_at }))
      .sort((a, b) => b.published_at.localeCompare(a.published_at));
  }

  /** Tries again after a network failure, a 429 or a 5xx: uploads are many and long. */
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
    if (status < 200 || status > 299) throw new CliError(`${what} failed: the storage answered ${status}.`, status >= 500 || status === 429 ? EXIT.unavailable : EXIT.error);
  }

  private async get(what: string, url: string): Promise<Response> {
    let res!: Response;
    await this.transfer(what, async () => (res = await this.fetchImpl(url)).status);
    return res;
  }

  private async put(path: string, name: string, size: number, contentType: string, send: (upload: Upload) => Promise<number>): Promise<void> {
    await this.retry(async () => {
      const upload = await this.client.json<Upload & { upload_id: string }>(
        "create_asset_upload",
        { path: this.path, body: { path, content_length: size, content_type: contentType } },
        `Uploading ${name}`,
      );
      await this.transfer(`Uploading ${name}`, () => send(upload));
      await this.client.call("complete_asset_upload", { path: { ...this.path, upload_id: upload.upload_id } }, `Uploading ${name}`);
    });
  }

  /** Uploads a file's content under its hash. */
  putObject(file: string, asset: AssetFile): Promise<void> {
    return this.put(OBJECTS + asset.sha256, asset.path, asset.size, "application/octet-stream", (upload) => sendFile(upload, file, asset));
  }

  private putJson(path: string, name: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value);
    return this.put(path, name, Buffer.byteLength(text), "application/json", async (u) => (await this.fetchImpl(u.url, { method: u.method, headers: u.headers, body: text })).status);
  }

  putVersion(v: AssetVersion): Promise<void> {
    return this.putJson(`${VERSIONS}${v.version}.json`, `version ${v.version}`, v);
  }

  putLive(v: AssetVersion): Promise<void> {
    return this.putJson(LIVE, "the live version", v);
  }

  private async sign(paths: string[]): Promise<Download[]> {
    return (await this.client.json<{ files: Download[] }>("sign_asset_downloads", { path: this.path, body: { paths } }, "Reading stored files")).files;
  }

  private async readVersion(path: string, name: string): Promise<AssetVersion | undefined> {
    return this.retry(async () => {
      const [file] = await this.sign([path]);
      if (!file?.url) {
        if (!file?.error || file.error.code === "not_found") return undefined;
        throw new CliError(`Reading ${name} failed (${file.error.code}).`);
      }
      const v = (await (await this.get(`Reading ${name}`, file.url)).json()) as AssetVersion;
      if (v?.format !== 1 || !Array.isArray(v.files)) throw new CliError(`${name} was written by a newer exwave. Update the CLI, then try again.`);
      checkFiles(v.files, name);
      return v;
    });
  }

  version(name: string): Promise<AssetVersion | undefined> {
    return this.readVersion(`${VERSIONS}${name}.json`, `version ${name}`);
  }

  live(): Promise<AssetVersion | undefined> {
    return this.readVersion(LIVE, "the live version");
  }

  /** Downloads one file's content to `write`, and checks it against its hash. */
  async download(asset: AssetFile, write: (chunk: Uint8Array) => void, restart: () => void): Promise<void> {
    await this.retry(async () => {
      restart();
      const [file] = await this.sign([OBJECTS + asset.sha256]);
      if (!file?.url) throw new CliError(`${asset.path} is not stored in this game. Push it from a computer that has it: exwave assets push`, EXIT.notFound);
      const res = await this.get(`Downloading ${asset.path}`, file.url);
      const hash = createHash("sha256");
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          hash.update(chunk);
          write(chunk);
        }
      } catch (e) {
        throw new CliError(`Downloading ${asset.path} failed: ${(e as Error).message}.`, EXIT.unavailable);
      }
      if (hash.digest("hex") !== asset.sha256) throw new CliError(`Downloading ${asset.path} failed: the content does not match its hash.`, EXIT.unavailable);
    });
  }

  /** The rules that let every player read published files, created when missing. Returns the ones it could not create. */
  async openToPlayers(): Promise<{ created: string[]; blocked: string[] }> {
    const rules = await this.client.all<{ pattern: string }>("list_asset_rules", { path: this.path }, "Reading access rules");
    const created: string[] = [];
    const blocked: string[] = [];
    for (const pattern of PLAYER_RULES.filter((p) => !rules.some((r) => r.pattern === p))) {
      try {
        await this.client.call(
          "create_asset_rule",
          { path: this.path, body: { pattern, read: { everyone: true }, description: "Published assets (exwave assets publish)" } },
          "Letting players read published assets",
        );
        created.push(pattern);
      } catch (e) {
        // One of the studio's own rules already covers this path.
        if (!(e instanceof CliError) || e.apiError?.code !== "rule_overlaps") throw e;
        blocked.push(pattern);
      }
    }
    return { created, blocked };
  }
}
