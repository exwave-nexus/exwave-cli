import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import { type Deployment, FunctionsApi, type FunctionSummary } from "../api.js";
import { type Config, requireRemote } from "../config.js";
import { SOURCE_VERSION_MAX, UUID } from "../constants.js";
import { isProduction } from "../environments.js";
import { CliError, EXIT } from "../errors.js";
import { githubToken, runSummary, usesGitHubToken, warningLine } from "../github.js";
import { type Output, printJson } from "../output.js";
import { assertFunctionName } from "../validate.js";
import { type Bundle, bundleFunction, listLocalFunctions } from "./bundle.js";

export interface DeployOptions {
  activate?: boolean;
  sourceVersion?: string;
  /** Runs once everything is built, before the first upload. */
  beforeUpload?: () => Promise<void>;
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

/** The functions that are live now, by name. */
async function liveFunctions(api: FunctionsApi, required: boolean): Promise<Map<string, FunctionSummary> | undefined> {
  try {
    return new Map((await api.listFunctions()).map((f) => [f.name, f]));
  } catch (e) {
    // A game's first deploy turns Functions on.
    if (e instanceof CliError && e.apiError?.code === "functions_not_enabled") return new Map();
    // A key may be allowed to deploy but not to read: then every function is sent.
    if (!required && e instanceof CliError && e.exitCode === EXIT.forbidden) return undefined;
    throw e;
  }
}

/**
 * `exwave functions deploy [name…]`: bundles locally, uploads, activates. All functions when no
 * name is given. Everything is built before the first upload, so a build that fails changes
 * nothing, and a function whose live version has the same content is not sent again.
 *
 * In a GitHub Actions job without a key, it signs in with GitHub's own token.
 */
export async function deploy(config: Config, names: string[], env: NodeJS.ProcessEnv, out: Output, opts: DeployOptions = {}): Promise<void> {
  const fromGitHub = usesGitHubToken(env, config.apiKey);
  const { platform } = requireRemote(fromGitHub ? { ...config, apiKey: "github" } : config);
  if (fromGitHub && !UUID.test(platform)) {
    throw new CliError(`On GitHub without an Exwave key, --game takes the game's ID, not "${platform}". It is a UUID.`, EXIT.usage);
  }
  const targets = names.length > 0 ? names : listLocalFunctions(config);
  if (targets.length === 0) {
    throw new CliError(`No functions to deploy in ${relative(config.root, config.functionsDir) || "."}. Create one with: exwave functions new <name>`);
  }
  targets.forEach(assertFunctionName);
  const sourceVersion = (opts.sourceVersion ?? gitVersion(config.root))?.slice(0, SOURCE_VERSION_MAX);
  const connect = async () =>
    fromGitHub
      ? new FunctionsApi(config.apiUrl, await githubToken(env, opts.fetchImpl ?? fetch), platform, opts.fetchImpl, "Start the workflow again.")
      : new FunctionsApi(config.apiUrl, config.apiKey!, platform, opts.fetchImpl);
  const warn = (message: string) => out.err(warningLine(env, message));

  // First, so that a refused or paused repository stops before the build.
  const live = await liveFunctions(await connect(), fromGitHub);

  const bundler = opts.bundler ?? bundleFunction;
  const bundles: Bundle[] = [];
  for (const name of targets) {
    out.err(`Bundling ${name}…`);
    bundles.push(await bundler(config, name, env));
  }

  for (const why of new Set(bundles.flatMap((b) => b.withoutPackageJson ?? []))) {
    const which = bundles.filter((b) => b.withoutPackageJson === why).map((b) => b.name);
    out.err(`Built without package.json, because ${why}: ${which.join(", ")}. Each package has the version written in its import, for example "npm:zod@3.24.1".`);
  }

  await opts.beforeUpload?.();

  const active = (name: string) => {
    const a = live?.get(name)?.active_deployment;
    return a && typeof a === "object" ? a : undefined;
  };
  // An upload that is not activated was asked for on purpose: always send it.
  const isUnchanged = (b: Bundle) => opts.activate !== false && active(b.name)?.digest === b.digest;
  const unchanged = bundles.filter(isUnchanged);
  const changed = bundles.filter((b) => !isUnchanged(b));

  const deployed: (Deployment & { url: string })[] = [];
  // A new token: GitHub's lives a few minutes, and the build may have used them.
  const api = changed.length > 0 ? await connect() : undefined;
  for (const bundle of changed) {
    out.err(`Uploading ${bundle.name} (${(bundle.bytes.byteLength / 1024).toFixed(0)} KiB, ${bundle.digest.slice(0, 19)}…)`);
    const dep = await api!.deploy(bundle.name, bundle.bytes, bundle.digest, { activate: opts.activate, sourceVersion });
    const url = dep.url ?? `${config.invokeUrl}/${platform}/${bundle.name}`;
    deployed.push({ ...dep, url });
    if (!out.json) out.out(`${bundle.name}: version ${dep.version} ${dep.active ? "live" : "uploaded (not active)"} at ${url}`);
  }
  for (const b of unchanged) if (!out.json) out.out(`${b.name}: no change, version ${active(b.name)!.version} stays live`);

  // Players may still call these, so they are never deleted here.
  const local = new Set(targets);
  const missing = names.length === 0 && live ? [...live.values()].filter((f) => f.active_deployment && !local.has(f.name)).map((f) => f.name) : [];
  for (const name of missing) {
    warn(`${name} is live in Exwave but not in this folder. It continues to work. To delete it: exwave functions delete ${name}${isProduction(config) ? "" : ` --env ${config.envName}`}`);
  }

  if (out.json) printJson(out, { data: deployed, unchanged: unchanged.map((b) => b.name), missing });
  if (fromGitHub) {
    runSummary(
      env,
      [
        "### Exwave Functions",
        "",
        "| Function | Result |",
        "| --- | --- |",
        ...bundles.map((b) => {
          const dep = deployed[changed.indexOf(b)];
          return `| ${b.name} | ${dep ? `Version ${dep.version} is live` : "No change"} |`;
        }),
        ...missing.map((name) => `| ${name} | Not in the repository, still live |`),
      ].join("\n"),
    );
  }
}
