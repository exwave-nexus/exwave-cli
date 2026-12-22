import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CliError, EXIT } from "../errors.js";

/**
 * The asset manifest: one line per file, `<sha256> <size> <path>`, sorted by path. It is
 * committed next to exwave.toml, in any version control, and names exactly the files a
 * version of the game uses. The files themselves live in Asset Storage, by hash.
 */
export interface AssetFile {
  /** Relative to the assets folder, with forward slashes on every OS. */
  path: string;
  sha256: string;
  size: number;
}

export const DEFAULT_MANIFEST = "exwave-assets.lock";
const HEADER = "# Exwave assets: commit this file. Written by exwave assets push; do not edit it.";
const LINE = /^([0-9a-f]{64}) (\d+) (.+)$/;

/** Why a path cannot be an asset's path, or undefined when it can. Checked on every manifest read, since pull writes to it. */
export function pathProblem(path: string): string | undefined {
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) return "it has an empty, '.' or '..' part";
  // biome-ignore lint: control characters are the point
  if (/[\u0000-\u001f\u007f]/.test(path)) return "it has a control character";
  if (/[\\:{}]/.test(path)) return "it has one of \\ : { }";
  if (Buffer.byteLength(path) > 600) return "it is longer than 600 bytes";
  return undefined;
}

const byPath = (a: AssetFile, b: AssetFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function body(files: AssetFile[]): string {
  return [...files]
    .sort(byPath)
    .map((f) => `${f.sha256} ${f.size} ${f.path}\n`)
    .join("");
}

export function formatManifest(files: AssetFile[]): string {
  return `${HEADER}\n${body(files)}`;
}

/** Names the content of a manifest: the same files give the same digest. */
export function manifestDigest(files: AssetFile[]): string {
  return createHash("sha256").update(body(files)).digest("hex");
}

export function checkFiles(files: AssetFile[], source: string): AssetFile[] {
  const seen = new Set<string>();
  for (const f of files) {
    const problem = typeof f?.path === "string" ? pathProblem(f.path) : "it has no path";
    if (problem) throw new CliError(`${source}: "${f?.path}" cannot be an asset: ${problem}.`, EXIT.usage);
    if (!/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0) throw new CliError(`${source}: "${f.path}" has no valid hash and size.`, EXIT.usage);
    if (seen.has(f.path)) throw new CliError(`${source}: "${f.path}" is there twice. Run exwave assets push to write it again.`, EXIT.usage);
    seen.add(f.path);
  }
  return files;
}

export function parseManifest(text: string, source: string): AssetFile[] {
  const files: AssetFile[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line || line.startsWith("#")) return;
    const m = LINE.exec(line);
    if (!m) {
      const conflict = /^(<{7}|={7}|>{7})/.test(line) ? " It has merge conflicts:" : "";
      throw new CliError(`${source} (line ${i + 1}) is not a manifest line.${conflict} run exwave assets push to write it again.`, EXIT.usage);
    }
    files.push({ sha256: m[1]!, size: Number(m[2]), path: m[3]! });
  });
  return checkFiles(files, source);
}

export function readManifest(file: string): AssetFile[] | undefined {
  return existsSync(file) ? parseManifest(readFileSync(file, "utf8"), basename(file)) : undefined;
}

/** Writes the manifest; false when it already says the same. */
export function writeManifest(file: string, files: AssetFile[]): boolean {
  const text = formatManifest(files);
  if (existsSync(file) && readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return false;
  writeFileSync(file, text);
  return true;
}

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (d) => hash.update(d))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Files no game downloads: hidden ones, Unity's .meta files and what file browsers leave behind. */
const ignored = (name: string) => name.startsWith(".") || name.endsWith(".meta") || name === "Thumbs.db" || name === "desktop.ini";

/** Every file under `folder`, hashed. Symbolic links are not followed; their paths go to `skipped`. */
export async function scanFolder(folder: string, skipped: string[] = []): Promise<AssetFile[]> {
  const paths: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (ignored(e.name)) continue;
      const path = prefix + e.name;
      if (e.isDirectory()) walk(join(dir, e.name), `${path}/`);
      else if (e.isFile()) paths.push(path);
      else skipped.push(path);
    }
  };
  walk(folder, "");
  const files: AssetFile[] = [];
  for (const path of paths) {
    // macOS may hand out decomposed accents, and finds a file by either spelling: write the usual one.
    const name = process.platform === "darwin" ? path.normalize("NFC") : path;
    const file = join(folder, path);
    files.push({ path: name, sha256: await hashFile(file), size: statSync(file).size });
  }
  return checkFiles(files, folder).sort(byPath);
}
