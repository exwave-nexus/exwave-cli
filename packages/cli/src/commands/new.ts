import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { type Config, PROJECT_FILE } from "../config.js";
import { CliError } from "../errors.js";
import { extractEmbedded, standalone } from "../standalone.js";
import type { Output } from "../output.js";
import { assertFunctionName } from "../validate.js";

/** The starter template: `templates/` in the repo, copied into the package at build. */
export function templatesDir(): string {
  const embedded = standalone();
  if (embedded) return extractEmbedded(embedded, "templates");
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "..", "templates"), join(here, "..", "..", "..", "..", "templates")]) {
    if (existsSync(join(candidate, "starter"))) return candidate;
  }
  throw new CliError("Starter template not found in this installation.");
}

/**
 * `exwave functions new <name>`: creates functions/<name>/index.ts. In a folder
 * without exwave.json it first sets up the project from the starter template.
 */
export function newFunction(config: Config, name: string, out: Output, opts: { platform?: string } = {}): void {
  assertFunctionName(name);
  const starter = join(templatesDir(), "starter");
  const projectFile = join(config.root, PROJECT_FILE);
  if (!existsSync(projectFile)) {
    cpSync(starter, config.root, {
      recursive: true,
      filter: (src) => !src.includes(join("functions", "hello")),
      force: false,
      errorOnExist: false,
    });
    // npm drops .gitignore from published packages, so the template ships it as _gitignore.
    const ignore = join(config.root, "_gitignore");
    if (existsSync(ignore)) {
      if (existsSync(join(config.root, ".gitignore"))) {
        writeFileSync(join(config.root, ".gitignore"), `${readFileSync(join(config.root, ".gitignore"), "utf8").trimEnd()}\n${readFileSync(ignore, "utf8")}`);
        unlinkSync(ignore);
      } else renameSync(ignore, join(config.root, ".gitignore"));
    }
    const project = JSON.parse(readFileSync(projectFile, "utf8")) as Record<string, unknown>;
    if (opts.platform) project.platform = opts.platform;
    writeFileSync(projectFile, `${JSON.stringify(project, null, 2)}\n`);
    out.out(`Created ${PROJECT_FILE}, deno.json, .env.example and .gitignore.`);
  }
  const dir = join(config.functionsDir, name);
  if (existsSync(join(dir, "index.ts"))) throw new CliError(`${relative(config.root, dir)}/index.ts already exists.`);
  mkdirSync(dir, { recursive: true });
  const source = readFileSync(join(starter, "functions", "hello", "index.ts"), "utf8").replaceAll("hello", name);
  writeFileSync(join(dir, "index.ts"), source);
  out.out(`Created ${relative(config.root, join(dir, "index.ts"))}.`);
  out.out(`Run it locally with: exwave functions serve`);
}
