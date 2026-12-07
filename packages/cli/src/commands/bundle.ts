import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Config } from "../config.js";
import { MAX_BUNDLE_BYTES } from "../constants.js";
import { edgeRuntimeCommand, run } from "../edge-runtime.js";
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

/** Builds functions/<name>/index.ts into .exwave/bundles/<name>.eszip with the pinned edge-runtime. */
export async function bundleFunction(config: Config, name: string, env: NodeJS.ProcessEnv): Promise<Bundle> {
  assertFunctionName(name);
  const entry = join(config.functionsDir, name, "index.ts");
  if (!existsSync(entry)) throw new CliError(`No ${relative(config.root, entry)}. Create it with: exwave functions new ${name}`);
  const outDir = join(ensureExwaveDir(config.root), "bundles");
  mkdirSync(outDir, { recursive: true });
  const output = join(outDir, `${name}.eszip`);
  const usingBin = Boolean(env.EXWAVE_EDGE_RUNTIME_BIN);
  const toContainer = (p: string) => (usingBin ? p : `/work/${relative(config.root, p).split("\\").join("/")}`);
  const runner = edgeRuntimeCommand(["bundle", "--entrypoint", toContainer(entry), "--output", toContainer(output)], {
    env,
    mounts: [{ host: config.root, container: "/work" }],
    workdir: "/work",
  });
  const code = await run(runner, { cwd: config.root, stdio: ["ignore", "inherit", "inherit"] });
  if (code !== 0) throw new CliError(`Bundling ${name} failed (exit ${code}).`);
  const bytes = new Uint8Array(readFileSync(output));
  if (bytes.byteLength > MAX_BUNDLE_BYTES) {
    throw new CliError(`${name}'s bundle is ${(bytes.byteLength / 1048576).toFixed(1)} MiB; the limit is 20 MiB.`);
  }
  return { name, path: output, bytes, digest: digestOf(bytes) };
}
