import { appendFileSync } from "node:fs";
import { ApiClient } from "../client.js";
import { type AssetsDeployment, prepareAssetsDeploy } from "../commands/assets.js";
import { deploy as deployFunctions, type DeployOptions } from "../commands/deploy.js";
import { declaredParts } from "../commands/parts.js";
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

  private async call<T>(op: string, what: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.json<T>(op, { path: { platform: this.game } }, what);
      } catch (e) {
        if (!(e instanceof CliError) || e.exitCode !== EXIT.unavailable || attempt === 4) throw e;
        await this.ctx.sleep(1000 * 2 ** (attempt - 1));
      }
    }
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
 * Deploys the functions and the files of this commit to the environment that follows its
 * branch. Everything is built and compared before the first change.
 */
export async function ciDeploy(ctx: Context, game: string | undefined, opts: Pick<DeployOptions, "bundler"> = {}): Promise<void> {
  const run = new GithubRun(ctx, game);
  // Again, after the build: somebody may have paused it or changed the branch since the first step.
  const environment = await run.start();
  if (!environment) return;
  const { name } = environment;
  const config = targetOf(ctx, environment);
  const parts = declaredParts(config).filter((p) => p !== "server");
  if (parts.length === 0) throw new CliError(`Nothing to deploy: ${PROJECT_FILE} declares no [functions] or [assets], and there is no functions folder.`, EXIT.usage);
  ui(ctx.out).info(`Deploying to ${config.bound!.label}`);
  runSummary(ctx.env, `## Deploy to ${name}\n`);

  // One after the other: files are compared, functions are built, then both change.
  let files: AssetsDeployment | undefined;
  if (parts.includes("assets")) files = await prepareAssetsDeploy(ctx, { yes: true }, { config, client: run.client });
  if (parts.includes("functions")) {
    const sourceVersion = ctx.env.GITHUB_SHA?.slice(0, 12);
    await deployFunctions(config, [], ctx.env, ctx.out, { activate: true, sourceVersion, fetchImpl: ctx.fetch, ...opts });
  }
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
