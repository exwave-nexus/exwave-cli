import { execFileSync } from "node:child_process";
import { FunctionsApi } from "../api.js";
import { type Config, requireRemote } from "../config.js";
import { SOURCE_VERSION_MAX } from "../constants.js";
import { CliError } from "../errors.js";
import { type Output, printJson } from "../output.js";
import { assertFunctionName } from "../validate.js";
import { type Bundle, bundleFunction, listLocalFunctions } from "./bundle.js";

export interface DeployOptions {
  activate?: boolean;
  sourceVersion?: string;
  /** Tests inject a bundler and fetch. */
  bundler?: (config: Config, name: string, env: NodeJS.ProcessEnv) => Promise<Bundle>;
  fetchImpl?: typeof fetch;
}

function gitVersion(cwd: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return undefined;
  }
}

/** `exwave functions deploy [name…]`: bundles locally, uploads, activates. All functions when no name is given. */
export async function deploy(config: Config, names: string[], env: NodeJS.ProcessEnv, out: Output, opts: DeployOptions = {}): Promise<void> {
  const { platform, apiKey } = requireRemote(config);
  const targets = names.length > 0 ? names : listLocalFunctions(config);
  if (targets.length === 0) throw new CliError("No functions to deploy. Create one with: exwave functions new <name>");
  targets.forEach(assertFunctionName);
  const sourceVersion = (opts.sourceVersion ?? gitVersion(config.root))?.slice(0, SOURCE_VERSION_MAX);
  const api = new FunctionsApi(config.apiUrl, apiKey, platform, opts.fetchImpl);
  const bundler = opts.bundler ?? bundleFunction;
  const deployed: unknown[] = [];
  for (const name of targets) {
    out.err(`Bundling ${name}…`);
    const bundle = await bundler(config, name, env);
    out.err(`Uploading ${name} (${(bundle.bytes.byteLength / 1024).toFixed(0)} KiB, ${bundle.digest.slice(0, 19)}…)`);
    const dep = await api.deploy(name, bundle.bytes, bundle.digest, { activate: opts.activate, sourceVersion });
    const url = dep.url ?? `${config.invokeUrl}/${platform}/${name}`;
    if (out.json) deployed.push({ ...dep, url });
    else out.out(`${name}: version ${dep.version} ${dep.active ? "live" : "uploaded (not active)"} at ${url}`);
  }
  if (out.json) printJson(out, { data: deployed });
}
