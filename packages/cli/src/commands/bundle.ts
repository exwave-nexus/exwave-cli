import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Config } from "../config.js";
import { MAX_BUNDLE_BYTES } from "../constants.js";
import { capture, edgeRuntimeCommand } from "../edge-runtime.js";
import { CliError } from "../errors.js";
import { ensureExwaveDir } from "../project.js";
import { assertFunctionName } from "../validate.js";

export function listLocalFunctions(config: Config): string[] {
  if (!existsSync(config.functionsDir)) return [];
  return readdirSync(config.functionsDir)
    .filter((n) => !n.startsWith("_") && !n.startsWith("."))
    .filter((n) => statSync(join(config.functionsDir, n)).isDirectory() && existsSync(join(config.functionsDir, n, "index.ts")))
    .sort();
}

export function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export interface Bundle {
  name: string;
  path: string;
  bytes: Uint8Array;
  digest: string;
}

/** The folder Docker must see: the repository, or the closest folder with both the project and the functions. */
export function mountRoot(root: string, functionsDir: string): string {
  const holds = (dir: string, path: string) => {
    const r = relative(dir, path);
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  let common = root;
  while (!holds(common, functionsDir) && dirname(common) !== common) common = dirname(common);
  // Functions may import files from anywhere in the repository (a monorepo's packages/shared).
  for (let dir = common; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return common;
  }
}

/** The package.json that applies to a folder, if any: edge-runtime looks for it in every parent. */
function packageJsonFor(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, "package.json"))) return join(d, "package.json");
    if (dirname(d) === d) return undefined;
  }
}

const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;

/**
 * Builds functions/<name>/index.ts into .exwave/bundles/<name>.eszip with the pinned edge-runtime.
 *
 * With a package.json, edge-runtime takes every package from node_modules: it refuses an
 * `npm:` import that package.json does not list, and it packs all of node_modules, with the
 * development tools. In these two cases the function is built again without package.json, as
 * `exwave functions serve` runs it: each `npm:` import then gets the version written in it.
 */
export async function bundleFunction(config: Config, name: string, env: NodeJS.ProcessEnv, note: (line: string) => void = () => {}): Promise<Bundle> {
  assertFunctionName(name);
  const entry = join(config.functionsDir, name, "index.ts");
  if (!existsSync(entry)) throw new CliError(`No ${relative(config.root, entry)}. Create it with: exwave functions new ${name}`);
  const outDir = join(ensureExwaveDir(config.root), "bundles");
  mkdirSync(outDir, { recursive: true });
  const output = join(outDir, `${name}.eszip`);
  const usingBin = Boolean(env.EXWAVE_EDGE_RUNTIME_BIN);
  const mount = mountRoot(config.root, config.functionsDir);
  const toContainer = (p: string) => (usingBin ? p : `/work/${relative(mount, p).split("\\").join("/")}`);
  const build = async (extra: Record<string, string>) => {
    rmSync(output, { force: true });
    const runner = edgeRuntimeCommand(["bundle", "--entrypoint", toContainer(entry), "--output", toContainer(output)], {
      env,
      mounts: [{ host: mount, container: "/work" }],
      workdir: "/work",
      envVars: extra,
    });
    const result = await capture(runner, { cwd: config.root, env: { ...env, ...(usingBin ? extra : {}) } });
    return { ...result, size: result.code === 0 ? statSync(output).size : 0 };
  };

  const first = await build({});
  let last = first;
  const notListed = first.code !== 0 && first.output.includes("Could not find a matching package");
  const tooBig = first.size > MAX_BUNDLE_BYTES;
  const packageJson = notListed || tooBig ? packageJsonFor(dirname(entry)) : undefined;
  if (packageJson) {
    last = await build({ DENO_NO_PACKAGE_JSON: "1" });
    if (last.code === 0 && last.size <= MAX_BUNDLE_BYTES) {
      const file = relative(config.root, packageJson) || "package.json";
      note(
        `${name}: built without ${file}, because ${notListed ? "it does not list a package that the function imports" : `node_modules makes the function ${mib(first.size)}`}. ` +
          'Each package has the version written in its import, for example "npm:zod@3.24.1".',
      );
    }
  }
  if (last.code !== 0) {
    if (tooBig) {
      throw new CliError(
        `${name}'s bundle is ${mib(first.size)}; the limit is 20 MiB. It contains all of node_modules. ` +
          'Import packages as "npm:<package>@<version>", or install only what the functions need (for example npm ci --omit=dev).',
      );
    }
    // The first error is the useful one: it names the package to add to package.json.
    throw new CliError(`${first.output.trimEnd()}\nBundling ${name} failed (exit ${first.code}).`);
  }
  const bytes = new Uint8Array(readFileSync(output));
  if (bytes.byteLength > MAX_BUNDLE_BYTES) throw new CliError(`${name}'s bundle is ${mib(bytes.byteLength)}; the limit is 20 MiB.`);
  return { name, path: output, bytes, digest: digestOf(bytes) };
}
