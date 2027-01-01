import { appendFileSync } from "node:fs";
import { ApiClient, whenAvailable } from "../client.js";
import { type AssetsDeployment, prepareAssetsDeploy } from "../commands/assets.js";
import { deploy as deployFunctions, type DeployOptions } from "../commands/deploy.js";
import { declaredParts } from "../commands/parts.js";
import { applySettings, finishSettings, type SettingsFile, settingsOf, type SettingsReport } from "../commands/settings.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { annotation, githubTokens, onGitHub, runSummary, warningLine } from "../github.js";
import { ui } from "../ui/print.js";

/** What Exwave answers a workflow run: the environment that follows its branch, if any. */
interface StartedRun {
  environment: { name: string; platform_id: string } | null;
  followed_branches: string[];
}

/** The run of the workflow that GitHub started, signed in with GitHub's own token. */
class GithubRun {
  readonly client: ApiClient;
  private readonly game: string;

  constructor(
    private readonly ctx: Context,
    game: string | undefined,
  ) {
    if (!onGitHub(ctx.env)) throw new UsageError("This command is for the workflow on GitHub. On your computer: exwave ci setup, or exwave deploy.");
    if (!game || !UUID.test(game)) throw new UsageError("--game takes the game's ID here. exwave ci setup writes it to the workflow file.");
    this.game = game;
    this.client = new ApiClient(ctx.apiUrl, githubTokens(ctx.env, ctx.fetch), ctx.fetch, "Start the workflow again.");
  }

  private call<T>(op: string, what: string, input: { body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
    return whenAvailable(this.ctx.sleep, () => this.client.json<T>(op, { path: { platform: this.game }, ...input }, what));
  }

  /** The environment to deploy to. Exwave refuses a paused one, and a run older than the last. */
  async start(): Promise<{ name: string; platform_id: string } | undefined> {
    const { environment, followed_branches: followed } = await this.call<StartedRun>("platforms.github.runs.start", "Asking Exwave where this branch deploys");
    if (environment) return environment;
    const branch = this.ctx.env.GITHUB_REF_NAME ?? "this branch";
    const message = `No environment follows ${branch}, so nothing was deployed. ${followed.length > 0 ? `Followed: ${followed.join(", ")}` : "No branch is followed yet"}.`;
    this.ctx.out.err(annotation("notice", message));
    runSummary(this.ctx.env, message);
    return undefined;
  }

  settings(body: SettingsFile, afterFunctions = false): Promise<SettingsReport> {
    return this.call("platforms.github.runs.settings", "Applying the settings", { body, query: afterFunctions ? { after_functions: "true" } : {} });
  }

  finish(): Promise<void> {
    return this.call("platforms.github.runs.finish", "Reporting the deploy");
  }
}

/** The workflow's first step, before it gets the code: most branches deploy nothing. */
export async function ciStart(ctx: Context, game: string | undefined): Promise<void> {
  const environment = await new GithubRun(ctx, game).start();
  if (environment) ui(ctx.out).ok(`This branch deploys to ${environment.name}`);
  if (ctx.env.GITHUB_OUTPUT) appendFileSync(ctx.env.GITHUB_OUTPUT, `environment=${environment?.name ?? ""}\n`);
}

/** The project here, aimed at the environment that Exwave named. exwave.toml can't choose another one. */
function targetOf(ctx: Context, environment: { name: string; platform_id: string }): Config {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: environment.platform_id, envName: environment.name });
  if (!config.project) throw new CliError(`There is no ${PROJECT_FILE} in ${ctx.cwd}. In the workflow file, project names its folder: exwave ci setup writes it.`, EXIT.usage);
  const { name } = environment;
  // The lock file goes with the project's own game, whose versions all environments share.
  const game = config.project.game ?? environment.platform_id;
  return {
    ...config,
    game,
    gameFrom: "project",
    // GitHub's token signs in, also when the job has a key for something else.
    apiKey: undefined,
    logsApiKey: undefined,
    bound: { game: { id: environment.platform_id, slug: game, name: game }, slug: game, label: `${game}, environment ${name}` },
  };
}

/**
 * The settings of this commit. Also sent when the file has none: Nexus keeps the sections of
 * the file read-only, so it has to know that one is gone. What it returns goes on once the
 * functions are deployed.
 */
async function deploySettings(ctx: Context, run: GithubRun, config: Config): Promise<() => Promise<void>> {
  const settings = settingsOf(config);
  const send = (body: SettingsFile, afterFunctions?: boolean) => run.settings(body, afterFunctions);
  const applied = await applySettings(ctx, settings, send);
  reportSettings(ctx, config, "Settings", applied);
  return async () => {
    const last = await finishSettings(settings, applied, send);
    if (last && last.changes.length + last.notices.length > 0) reportSettings(ctx, config, "Settings after the functions", last);
  };
}

function reportSettings(ctx: Context, config: Config, title: string, { changes, notices }: SettingsReport): void {
  const u = ui(ctx.out);
  for (const change of changes) u.ok(change.text);
  for (const notice of notices) ctx.out.err(warningLine(ctx.env, notice.text));
  if (declaredParts(config).includes("settings")) {
    const lines = [...changes, ...notices].map((item) => `- ${item.text}`);
    runSummary(ctx.env, `\n### ${title}\n\n${changes.length === 0 ? "No change.\n" : ""}${lines.join("\n")}\n`);
  }
}

/**
 * Deploys the settings, the functions and the files of this commit to the environment that
 * follows its branch. Everything is built and compared before the first change. Only files
 * wait for the settings, if there are any: their access rules may name a new player group.
 */
export async function ciDeploy(ctx: Context, game: string | undefined, opts: Pick<DeployOptions, "bundler"> = {}): Promise<void> {
  const run = new GithubRun(ctx, game);
  // Again, after the build: somebody may have paused it or changed the branch since the first step.
  const environment = await run.start();
  if (!environment) return;
  const { name } = environment;
  const config = targetOf(ctx, environment);
  const parts = declaredParts(config).filter((p) => p !== "server");
  if (parts.length === 0) throw new CliError(`Nothing to deploy: ${PROJECT_FILE} declares no [functions], [assets] or settings such as [database], and there is no functions folder.`, EXIT.usage);
  ui(ctx.out).info(`Deploying to ${config.bound!.label}`);
  runSummary(ctx.env, `## Deploy to ${name}\n`);

  let files: AssetsDeployment | undefined;
  const prepareFiles = async () => {
    if (parts.includes("assets")) files = await prepareAssetsDeploy(ctx, { yes: true }, { config, client: run.client });
  };
  const withSettings = parts.includes("settings");
  if (!withSettings) await prepareFiles();
  let finishAfterFunctions = async () => {};
  const beforeUpload = async () => {
    finishAfterFunctions = await deploySettings(ctx, run, config);
    if (withSettings) await prepareFiles();
  };
  if (parts.includes("functions")) {
    const sourceVersion = ctx.env.GITHUB_SHA?.slice(0, 12);
    await deployFunctions(config, [], ctx.env, ctx.out, { activate: true, sourceVersion, fetchImpl: ctx.fetch, beforeUpload, ...opts });
  } else await beforeUpload();
  await finishAfterFunctions();
  const live = await files?.run();
  if (live) runSummary(ctx.env, `\n### Files\n\nVersion ${live.version} is live${live.changed ? "" : ", as before"}.`);
  try {
    await run.finish();
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    // The deploy is done: only the "Last deploy" line in Nexus is missing.
    ctx.out.err(warningLine(ctx.env, `${name} is deployed, but Nexus does not show it as the last deploy: ${e.message}`));
  }
}
