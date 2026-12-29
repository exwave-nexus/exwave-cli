import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { CliError, EXIT } from "../errors.js";

/** A file of a version. Its bytes live in Asset Storage, under their SHA-256. */
export interface AssetFile {
  /** Relative to the project (or to [assets] folder), with forward slashes on every OS. */
  path: string;
  sha256: string;
  size: number;
}

/** Why a path cannot be an asset's path, or undefined when it can. Checked on every list from Exwave, since pull writes to it. */
export function pathProblem(path: string): string | undefined {
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) return "it has an empty, '.' or '..' part";
  // biome-ignore lint: control characters are the point
  if (/[\u0000-\u001f\u007f]/.test(path)) return "it has a control character";
  if (/[\\:{}]/.test(path)) return "it has one of \\ : { }";
  if (Buffer.byteLength(path) > 600) return "it is longer than 600 bytes";
  return undefined;
}

export function checkFiles(files: AssetFile[], source: string): AssetFile[] {
  const seen = new Set<string>();
  for (const f of files) {
    const problem = typeof f?.path === "string" ? pathProblem(f.path) : "it has no path";
    if (problem) throw new CliError(`${source}: "${f?.path}" cannot be an asset: ${problem}.`, EXIT.usage);
    if (!/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0) throw new CliError(`${source}: "${f.path}" has no valid hash and size.`, EXIT.usage);
    if (seen.has(f.path)) throw new CliError(`${source}: "${f.path}" is there twice.`, EXIT.usage);
    seen.add(f.path);
  }
  return files;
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
