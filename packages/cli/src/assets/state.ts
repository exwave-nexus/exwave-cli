import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureExwaveDir } from "../project.js";
import { hashFile } from "./files.js";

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
  /** By game: an env can send the same folders to a game of its own. */
  games: Record<string, GameState>;
  /** The person wants Git to keep the assets folders too: do not ask again. */
  gitKeeps?: boolean;
}

interface GameState {
  /** Each file as this computer last sent or got it: tells the person's own changes from everyone else's. */
  synced: Record<string, string>;
  /** The last version whose files are all here. */
  version?: number;
}

/**
 * `.exwave/assets/`: what this computer knows about its asset files, never committed.
 */
export class LocalState {
  private constructor(
    private readonly dir: string,
    private data: StateFile,
    private readonly game: string,
  ) {}

  static open(root: string, game: string): LocalState {
    const dir = join(root, ".exwave", "assets");
    let data: StateFile = { format: 1, seen: {}, games: {} };
    try {
      const read = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as StateFile;
      if (read?.format === 1 && read.seen && read.games) data = read;
    } catch {
      // None yet, or unreadable: files are read again, and nothing counts as unchanged.
    }
    // Paths are keys: no prototype, so that any name is safe.
    const map = <T>(o: Record<string, T>): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, o);
    const games = map(Object.fromEntries(Object.entries(data.games).map(([name, g]) => [name, { ...g, synced: map(g.synced) }])));
    games[game] ??= { synced: map({}) };
    return new LocalState(dir, { ...data, seen: map(data.seen), games }, game);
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

  get gitKeeps(): boolean {
    return this.data.gitKeeps === true;
  }
  set gitKeeps(keeps: boolean) {
    this.data.gitKeeps = keeps || undefined;
  }

  private get here(): GameState {
    return this.data.games[this.game]!;
  }
  get version(): number | undefined {
    return this.here.version;
  }
  set version(n: number | undefined) {
    this.here.version = n;
  }

  synced(path: string): string | undefined {
    return this.here.synced[path];
  }
  setSynced(path: string, sha256: string | undefined): void {
    if (sha256 === undefined) delete this.here.synced[path];
    else this.here.synced[path] = sha256;
  }
  syncedPaths(): string[] {
    return Object.keys(this.here.synced);
  }
  /** Paths moved below another folder (`folder` became `folders`). What Exwave has keeps its paths: the next push moves them. */
  movePaths(move: (path: string) => string): void {
    const moved = <T>(o: Record<string, T>) => Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(Object.entries(o).map(([k, v]) => [move(k), v])));
    this.data.seen = moved(this.data.seen);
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
