import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureExwaveDir } from "../project.js";
import { hashFile } from "./manifest.js";

/** What a file looked like when it was last read, to not read it again. */
interface Seen {
  sha256: string;
  size: number;
  mtime: number;
  ctime: number;
  /** When it was read: a change in the same instant would keep its times. */
  at: number;
}

interface StateFile {
  format: 1;
  seen: Record<string, Seen>;
  /** Each file as it was here when it last matched the list: tells the person's own changes from everyone else's. */
  synced?: Record<string, string>;
  /** The last version pushed or pulled here. */
  version?: number;
}

/**
 * `.exwave/assets/`: what this computer knows about its asset files, never committed.
 */
export class LocalState {
  private constructor(
    private readonly dir: string,
    private data: StateFile,
  ) {}

  static open(root: string): LocalState {
    const dir = join(root, ".exwave", "assets");
    let data: StateFile = { format: 1, seen: {} };
    try {
      const read = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as StateFile;
      if (read?.format === 1 && read.seen) data = read;
    } catch {
      // None yet, or unreadable: files are read again, and nothing counts as unchanged.
    }
    // Paths are keys: no prototype, so that any name is safe.
    const map = <T>(o: Record<string, T>): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, o);
    return new LocalState(dir, { ...data, seen: map(data.seen), synced: data.synced && map(data.synced) });
  }

  private ensure(...more: string[]): string {
    ensureExwaveDir(dirname(dirname(this.dir)));
    const dir = join(this.dir, ...more);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  save(): void {
    const file = join(this.ensure(), "state.json");
    const temp = `${file}.${randomUUID().slice(0, 8)}`;
    writeFileSync(temp, JSON.stringify(this.data));
    renameSync(temp, file);
  }

  /** False on a computer where assets were never pulled or pushed. */
  get started(): boolean {
    return this.data.synced !== undefined;
  }
  get version(): number | undefined {
    return this.data.version;
  }
  set version(n: number | undefined) {
    this.data.version = n;
  }

  synced(path: string): string | undefined {
    return this.data.synced?.[path];
  }
  setSynced(path: string, sha256: string | undefined): void {
    this.data.synced ??= Object.create(null) as Record<string, string>;
    if (sha256 === undefined) delete this.data.synced[path];
    else this.data.synced[path] = sha256;
  }
  syncedPaths(): string[] {
    return Object.keys(this.data.synced ?? {});
  }
  start(): void {
    this.data.synced ??= Object.create(null) as Record<string, string>;
  }
  /** Paths moved below another folder (`folder` became `folders`). */
  movePaths(move: (path: string) => string): void {
    const moved = <T>(o: Record<string, T>) => Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(Object.entries(o).map(([k, v]) => [move(k), v])));
    this.data.seen = moved(this.data.seen);
    if (this.data.synced) this.data.synced = moved(this.data.synced);
  }

  /** The file's hash, read only when its size or times changed. */
  async hash(path: string, file: string): Promise<{ sha256: string; size: number }> {
    const s = statSync(file);
    const known = this.data.seen[path];
    if (known && known.size === s.size && known.mtime === s.mtimeMs && known.ctime === s.ctimeMs && Math.max(s.mtimeMs, s.ctimeMs) < known.at - 2000) return known;
    const at = Date.now();
    const sha256 = await hashFile(file);
    const after = statSync(file);
    const seen = { sha256, size: after.size, mtime: after.mtimeMs, ctime: after.ctimeMs, at };
    // It changed while it was read: do not remember it.
    if (after.size === s.size && after.mtimeMs === s.mtimeMs) this.data.seen[path] = seen;
    else delete this.data.seen[path];
    return seen;
  }
  forgetSeenExcept(paths: Set<string>): void {
    for (const path of Object.keys(this.data.seen)) if (!paths.has(path)) delete this.data.seen[path];
  }

  /** A place to write a file before it takes its name. */
  temp(): string {
    return join(this.ensure("downloads"), randomUUID());
  }

  /** Puts a finished temporary file in its place, also from another disk. */
  place(temp: string, file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    try {
      renameSync(temp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
      const near = join(dirname(file), `.${randomUUID()}.part`);
      try {
        copyFileSync(temp, near);
        renameSync(near, file);
      } finally {
        rmSync(near, { force: true });
        rmSync(temp, { force: true });
      }
    }
  }
}
