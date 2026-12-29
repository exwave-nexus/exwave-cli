import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import { DEFAULT_LOCK, listFile } from "./lock.js";
import { pathProblem } from "./manifest.js";

/** The assets part of a project: which folders, and where paths start. */
export interface AssetsProject {
  config: Config;
  root: string;
  /** Paths in the list start here: the project's root, or [assets] folder. */
  base: string;
  /** The folders, relative to `base`. [""] with [assets] folder: everything below `base`. */
  folders: string[];
  /** `folder` in exwave.toml, which `folders` replaces. */
  single: string | undefined;
  /** The files of the version this disk was last in step with, in .exwave/. */
  list: string;
  /** In a Git repository: the file that says which version goes with a commit. */
  lock: string;
  lockName: string;
}

/** "Art/", ".\\Art" and "Art" are the same folder. */
export function cleanFolder(folder: string): string {
  return folder.replaceAll("\\", "/").replace(/^(\.\/+)+/, "").replace(/\/+$/, "").normalize("NFC");
}

/** Files that stay out: hidden ones and what file browsers leave behind. */
export const leftOut = (name: string) => name.startsWith(".") || name === "Thumbs.db" || name === "desktop.ini";

export function assertFolder(folder: string, source: string): void {
  const problem = pathProblem(folder) ?? (folder.split("/").some((p) => p.startsWith(".")) ? "it is hidden" : undefined);
  if (problem) throw new CliError(`${source}: "${folder}" cannot be an assets folder: ${problem}.`, EXIT.usage);
}

export function assetsProject(config: Config): AssetsProject | undefined {
  const section = config.project?.assets;
  if (!section || (section.folder === undefined && section.folders === undefined)) return undefined;
  const folders = section.folders?.map(cleanFolder);
  for (const f of folders ?? []) assertFolder(f, PROJECT_FILE);
  const lock = join(config.root, section.manifest ?? DEFAULT_LOCK);
  return {
    config,
    root: config.root,
    base: folders ? config.root : join(config.root, section.folder!),
    folders: folders ?? [""],
    single: folders ? undefined : cleanFolder(section.folder!),
    list: listFile(config.root),
    lock,
    lockName: basename(lock),
  };
}

/** Is this path in one of the folders, and a file the CLI may write? They must not reach .git or a script. */
export function inFolders(p: AssetsProject, path: string): boolean {
  return p.folders.some((f) => f === "" || path.startsWith(`${f}/`)) && !path.split("/").some(leftOut);
}

/** Stops before writing or deleting through a link: it can lead out of the project. */
export function assertNoLinks(p: AssetsProject, file: string): void {
  let at = p.root;
  for (const part of relative(p.root, dirname(file)).split(sep)) {
    at = join(at, part);
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new CliError(`${relative(p.root, at).replaceAll("\\", "/")} is a link, so nothing was written there. Use a real folder.`, EXIT.conflict);
    }
  }
}

export function loadAssets(ctx: Context, flags: { platform?: string; env?: string }): { config: Config; project: AssetsProject | undefined } {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project) throw new CliError(`No ${PROJECT_FILE} here. Run exwave init first: it links this folder to your game.`, EXIT.usage);
  return { config, project: assetsProject(config) };
}

export function requireAssets(ctx: Context, flags: { platform?: string; env?: string }): AssetsProject {
  const { project } = loadAssets(ctx, flags);
  if (!project || project.folders.length === 0) throw new CliError("This project has no assets folder yet. Mark one with: exwave assets add <folder>", EXIT.usage);
  return project;
}

export function editProjectFile(root: string, edit: (text: string) => string): boolean {
  const file = join(root, PROJECT_FILE);
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const after = edit(before);
  if (after === before) return false;
  writeFileSync(file, after);
  return true;
}
