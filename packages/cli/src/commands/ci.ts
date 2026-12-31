import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { Account } from "../accounts.js";
import { type GithubConnection, GithubConnectionApi } from "../ci/connection.js";
import {
  findRepository,
  folderInRepo,
  hasBranch,
  mainBranch,
  REPOSITORY_NAME,
  type Repository,
  suggestDirectory,
  suggestInstall,
  toRepoPath,
  validBranch,
} from "../ci/repository.js";
import { ciDeploy, ciStart } from "../ci/run.js";
import { findWorkflow, openWorkflow, type Workflow, type WorkflowFile, workflowText } from "../ci/workflow.js";
import { ApiClient } from "../client.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { PRODUCTION } from "../environments.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { git } from "../git.js";
import type { GameEnvironment, PlatformSummary } from "../nexus.js";
import { printJson, table } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { ago } from "./status.js";
import type { TaskFlags } from "./target.js";

export const CI_HELP = `exwave ci: deploy on every push to GitHub

  ci setup                 Choose the branch each environment follows, and write the workflow file
  ci status                The repository, the branches and the last deploys
  ci resume [environment]  Start deploys again after a rollback
  ci remove                Stop: disconnect the repository and delete the workflow file

A push to a branch deploys the functions and the files of exwave.toml to the environment
that follows it. Other branches deploy nothing. Game servers are not part of this:
exwave deploy server.

setup suggests an answer to each question. To give the answers yourself:
  --branch <env>=<branch>  The branch an environment follows, or none (repeatable).
                           --branch main is short for production=main
  --install <command>      The command that installs the packages, or none
  --build <command>        The command to run before the deploy, or none
  --directory <path>       The folder where these commands run, from the top of the repository
  --repository <o/name>    The GitHub repository (default: from the Git remote)
  --game <slug>            The game (default: game in exwave.toml)
  -y, --yes                Accept the suggestions, and that the next push can change production
  --force                  Replace a workflow file you changed, or another connected repository

Run setup again to change an answer. remove asks first, or needs --yes.
The workflow on GitHub runs ci start and ci deploy, which work only there.`;

export interface CiFlags extends TaskFlags {
  branch?: string[];
  directory?: string;
  install?: string;
  build?: string;
  repository?: string;
  yes?: boolean;
  force?: boolean;
}

const workflowUrl = (repository: string, file: string) => `https://github.com/${repository}/actions/workflows/${posix.basename(file)}`;

/** `exwave ci setup|status|resume|remove`, and `start|deploy` for the workflow. */
export async function ci(ctx: Context, args: string[], flags: CiFlags): Promise<number> {
  const [command, ...more] = args;
  if (!command) {
    ctx.out.out(CI_HELP);
    return EXIT.ok;
  }
  const commands: Record<string, (ctx: Context, flags: CiFlags) => Promise<void>> = {
    setup,
    status,
    resume: (c, f) => resume(c, f, more[0] ?? f.env),
    remove,
    start: (c, f) => ciStart(c, f.platform),
    deploy: (c, f) => ciDeploy(c, f.platform),
  };
  const run = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!run) throw new UsageError(`Unknown command "ci ${command}". See: exwave ci --help`);
  if (more.length > (command === "resume" ? 1 : 0)) throw new UsageError("Too many arguments. See: exwave ci --help");
  if (flags.env && command !== "resume") throw new UsageError(`exwave ci ${command} is about the whole game: run it without --env. setup takes --branch ${flags.env}=<branch>.`);
  await run(ctx, flags);
  return EXIT.ok;
}

/** The project's own game, whatever environment this folder uses: the connection belongs to it. */
function loadGame(ctx: Context, flags: CiFlags): Config {
  const config = loadConfig(ctx.cwd, { ...ctx.env, EXWAVE_ENV: undefined }, { platform: flags.platform });
  Object.assign(config, { choice: undefined, envName: undefined });
  if (config.gameFrom === "envs") Object.assign(config, { platform: config.project?.game, game: config.project?.game, gameFrom: "project" });
  return config;
}

async function findGame(ctx: Context, config: Config, flags: CiFlags): Promise<{ game: PlatformSummary; account: Account }> {
  await bindRemote(ctx, config, flags, { scope: "game" });
  const { game, slug, account } = config.bound!;
  if (!account) throw new CliError("You are not logged in. Run exwave login.", EXIT.auth);
  const platform = { ...game, id: config.platform!, slug };
  if (!UUID.test(slug)) return { game: platform, account };
  // An API key takes a UUID as it is: ask for the name, which the workflow file shows.
  const all = await account.api.platforms().catch(() => []);
  return { game: all.find((p) => p.id.toLowerCase() === config.platform) ?? platform, account };
}

/** An answer as the workflow keeps it, or what is wrong with it. */
type Read<T> = (typed: string) => { value: T } | { error: string };

/** Gets each answer from its flag, a question, or with --yes the suggestion. */
class Answers {
  private readonly missing: string[] = [];
  constructor(
    private readonly ctx: Context,
    private readonly yes: boolean,
  ) {}

  async get<T>(flag: string, given: string | undefined, question: string, suggestion: string, read: Read<T>, prefix = ""): Promise<T> {
    if (given !== undefined) return this.accept(flag, given, read);
    if (this.ctx.prompt && !this.yes) {
      const typed = await this.ctx.prompt.text(question, {
        suggestion,
        validate: (v) => {
          const r = read(v);
          return "error" in r ? r.error : undefined;
        },
      });
      return this.accept(flag, typed, read);
    }
    if (!this.yes) this.missing.push(`${flag} ${prefix}${/^[\w./-]+$/.test(suggestion) ? suggestion : JSON.stringify(suggestion)}`);
    return this.accept(flag, suggestion, read);
  }

  /** For what is nearly always right: only a flag changes it. */
  known<T>(flag: string, given: string | undefined, suggestion: string, read: Read<T>): T {
    return this.accept(flag, given ?? suggestion, read);
  }

  private accept<T>(flag: string, typed: string, read: Read<T>): T {
    const r = read(typed);
    if ("error" in r) throw new UsageError(`${flag}: ${r.error}`);
    return r.value;
  }

  /** Without a terminal, setup never guesses in silence. */
  finish(): void {
    if (this.missing.length > 0) throw new UsageError(`Pass --yes to accept these suggestions, or change them: ${this.missing.join(" ")}`);
  }
}

const NONE = "none";
const oneCommand: Read<string> = (typed) => {
  const text = typed.trim();
  if (/[\r\n]/.test(text)) return { error: "Give one line. Join commands with &&." };
  return { value: text.toLowerCase() === NONE ? "" : text };
};

function requireRepository(ctx: Context, flags: CiFlags): Repository & { github: string } {
  const repo = findRepository(ctx.cwd);
  if (!repo) throw new CliError("This folder is not in a Git repository. Run this in the repository of your game.", EXIT.usage);
  if (flags.repository !== undefined && !REPOSITORY_NAME.test(flags.repository)) throw new UsageError("--repository takes owner/name, for example my-studio/space-game.");
  const github = flags.repository ?? repo.github;
  if (!github) throw new CliError("This repository has no remote on github.com. Add one with git remote add, or pass --repository <owner/name>.", EXIT.usage);
  return { top: repo.top, github };
}

/** The workflow deploys what exwave.toml declares. */
function requireProject(top: string, config: Config): string {
  const project = config.project ? toRepoPath(top, config.root) : undefined;
  if (project) return project;
  const found = (git(top, ["ls-files", "--cached", "--others", "--exclude-standard", "--", `:(glob)**/${PROJECT_FILE}`]) ?? "").split("\n").filter(Boolean);
  if (found.length > 0) throw new CliError(`Run this in the folder of your game's ${PROJECT_FILE}: ${found.map((f) => posix.dirname(f)).join(" or ")}.`, EXIT.usage);
  throw new CliError(`No ${PROJECT_FILE} in this repository. Run exwave init first: it links this folder to your game.`, EXIT.usage);
}

/** Asks before something is replaced. Without a question, only --force allows it. */
async function confirmReplace(ctx: Context, flags: CiFlags, what: string): Promise<void> {
  if (flags.force) return;
  if (!ctx.prompt || flags.yes) throw new CliError(`${what} Nothing was changed. Pass --force to replace it.`, EXIT.conflict);
  if (!(await ctx.prompt.confirm(`${what} Replace it?`, false))) throw new CliError("Cancelled. Nothing was changed.");
}

const connectionApi = (ctx: Context, config: Config) => new GithubConnectionApi(new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch), config.platform!);

/** `--branch dev=develop`, by environment. A branch alone is production's. */
function branchFlags(given: string[], envs: GameEnvironment[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const text of given) {
    const cut = text.indexOf("=");
    const [name, branch] = cut < 0 ? [PRODUCTION, text] : [text.slice(0, cut), text.slice(cut + 1)];
    if (!envs.some((e) => e.name === name)) throw new UsageError(`--branch ${text}: this game has no environment ${name}. It has: ${envs.map((e) => e.name).join(", ")}.`);
    if (found.has(name)) throw new UsageError(`--branch names ${name} twice.`);
    found.set(name, branch);
  }
  return found;
}

/** The branch that each environment follows. An environment can follow none. */
async function askBranches(answers: Answers, top: string, envs: GameEnvironment[], given: Map<string, string>, connection: GithubConnection | undefined): Promise<Map<string, string>> {
  const now = new Map(connection?.branches.map((b) => [b.environment, b.branch]));
  const chosen = new Map<string, string>();
  for (const { name, isProduction } of envs) {
    const suggestion = connection ? now.get(name) : isProduction ? mainBranch(top) : hasBranch(top, name) ? name : undefined;
    const free = suggestion !== undefined && ![...chosen.values()].includes(suggestion) ? suggestion : NONE;
    const branch = await answers.get<string>("--branch", given.get(name), `Which branch does ${name} follow? (or ${NONE})`, free, (typed) => {
      const value = typed.trim();
      if (value.toLowerCase() === NONE) return { value: "" };
      if (!validBranch(top, value)) return { error: `"${typed}" is not a branch name.` };
      const other = [...chosen].find(([, b]) => b === value);
      return other ? { error: `${other[0]} already follows ${value}. Two environments can't follow the same branch.` } : { value };
    }, `${name}=`);
    if (branch) chosen.set(name, branch);
  }
  if (chosen.size === 0) throw new UsageError("No environment follows a branch, so there is nothing to set up. To stop deploys from GitHub: exwave ci remove");
  return chosen;
}

async function setup(ctx: Context, flags: CiFlags): Promise<void> {
  const u = ui(ctx.out);
  const { top, github: repository } = requireRepository(ctx, flags);
  const config = loadGame(ctx, flags);
  const project = requireProject(top, config);
  const { game, account } = await findGame(ctx, config, flags);
  const api = connectionApi(ctx, config);
  // Read first: a missing permission shows before the questions.
  const connection = await api.get();
  const envs = (await account.api.environments(config.platform!)).filter((e) => e.state === "active");
  const existing: WorkflowFile | undefined = findWorkflow(top, config.platform!) ?? openWorkflow(top, `.github/workflows/exwave-${game.slug}.yml`);
  // The answers of the last setup are the suggestions of this one.
  const before: Partial<Workflow> = existing?.workflow.gameId === config.platform ? existing!.workflow : {};
  const isHere = connection?.repository.toLowerCase() === repository.toLowerCase();
  if (connection && !isHere) await confirmReplace(ctx, flags, `${game.name} is connected to another repository, ${connection.repository}.`);

  const folder: Read<string> = (typed) => {
    const value = folderInRepo(top, ctx.cwd, typed);
    return value ? { value } : { error: `There is no folder "${typed}" in this repository.` };
  };
  const answers = new Answers(ctx, Boolean(flags.yes));
  const branches = await askBranches(answers, top, envs, branchFlags(flags.branch ?? [], envs), connection);
  const functions = toRepoPath(top, config.functionsDir) ?? project;
  const kept = before.directory !== undefined && "value" in folder(before.directory) ? before.directory : undefined;
  const directory = answers.known("--directory", flags.directory, kept ?? suggestDirectory(top, functions, project), folder);
  const where = directory === "." ? "" : ` (in ${directory})`;
  const installs = before.install || suggestInstall(top, directory);
  const install = installs || flags.install !== undefined ? await answers.get("--install", flags.install, `Which command installs the packages?${where}`, before.install === "" ? NONE : installs || NONE, oneCommand) : "";
  const build = await answers.get("--build", flags.build, `Which build command must run before the deploy?${where}`, before.build || NONE, oneCommand);
  answers.finish();

  const file = existing?.file ?? `.github/workflows/exwave-${game.slug}.yml`;
  const text = workflowText({ gameName: game.name, gameId: config.platform!, project, directory, install, build, runner: before.runner, timeout: existing?.old ? undefined : before.timeout });
  const same = existing?.text.replace(/\r\n/g, "\n") === text;
  if (existing && !same && before.gameId === undefined) await confirmReplace(ctx, flags, `${file} exists and is not this game's workflow.`);
  else if (existing?.changed && !existing.old && !same) await confirmReplace(ctx, flags, `${file} was changed since the last setup.`);

  const production = branches.get(PRODUCTION);
  if (production) {
    u.info(`Everyone who can push to ${production} on ${repository} can change ${PRODUCTION}. On GitHub, protect this branch`);
    const isNew = !isHere || connection!.branches.find((b) => b.environment === PRODUCTION)?.branch !== production;
    if (isNew && !flags.yes) {
      const what = `The next push to ${production} changes ${PRODUCTION} at once: its functions and its files.`;
      if (!ctx.prompt) throw new UsageError(`${what} Pass --yes to agree.`);
      if (!(await ctx.prompt.confirm(`${what} Go on?`, false))) throw new CliError("Cancelled. Nothing was changed.");
    }
  }
  const saved = await api.set(repository, [...branches].map(([environment, branch]) => ({ environment, branch })));
  u.ok(`Connected ${repository}: ${[...branches].map(([environment, branch]) => `${environment} follows ${branch}`).join(", ")}`);
  if (!same) {
    mkdirSync(dirname(join(top, file)), { recursive: true });
    writeFileSync(join(top, file), text);
  }
  u.ok(same ? `${file} is up to date` : `${existing ? "Updated" : "Created"} ${file}`);
  for (const b of saved.branches) if (b.paused) u.warn(`Deploys to ${b.environment} are paused since a rollback. Start them again with: exwave ci resume ${b.environment}`);

  if (ctx.out.json) {
    printJson(ctx.out, { game: { id: config.platform, slug: game.slug, name: game.name }, github: saved, workflow_file: file, written: !same });
  } else if (git(top, ["status", "--porcelain", "--", file])) {
    const all = [...branches.values()];
    ctx.out.err("");
    ctx.out.err(`Next: commit this file, then push it to ${all.join(" and ")}. A branch without it deploys nothing.`);
  }
}

async function connect(ctx: Context, flags: CiFlags): Promise<{ config: Config; api: GithubConnectionApi; top: string | undefined; workflow: WorkflowFile | undefined }> {
  const config = loadGame(ctx, flags);
  const { env: _, ...game } = flags;
  await bindRemote(ctx, config, game, { scope: "game" });
  const top = findRepository(ctx.cwd)?.top;
  return { config, api: connectionApi(ctx, config), top, workflow: top ? findWorkflow(top, config.platform!) : undefined };
}

async function requireConnection(config: Config, api: GithubConnectionApi): Promise<GithubConnection> {
  const connection = await api.get();
  if (connection) return connection;
  const e = new CliError(`No GitHub repository deploys ${config.game}. Connect one with: exwave ci setup`, EXIT.notFound);
  e.apiError = { code: "github_not_connected", message: e.message, status: 404 };
  throw e;
}

async function status(ctx: Context, flags: CiFlags): Promise<void> {
  const { config, api, workflow } = await connect(ctx, flags);
  const github = await requireConnection(config, api);
  if (ctx.out.json) return printJson(ctx.out, { ...github, workflow_file: workflow?.file ?? null });
  const rows = [
    ["Game", config.game!],
    ["Repository", github.repository],
    ["Workflow file", workflow?.file ?? "not in this folder's repository"],
  ];
  for (const line of table(rows)) ctx.out.out(line);
  ctx.out.out("");
  const branches = github.branches.map(({ environment, branch, paused, last_deploy: last }) => [
    environment,
    branch,
    paused ? "paused since a rollback" : "on every push",
    last ? `${last.commit.slice(0, 7)}, ${ago(last.deployed_at)}` : "none yet",
    last?.run_url ?? "",
  ]);
  if (branches.length === 0) ctx.out.out("No environment follows a branch.");
  else for (const line of table([["ENVIRONMENT", "BRANCH", "DEPLOYS", "LAST DEPLOY", ""], ...branches])) ctx.out.out(line.trimEnd());
  for (const b of github.branches) if (b.paused) ctx.out.err(`Start deploys to ${b.environment} again with: exwave ci resume ${b.environment}`);
}

async function resume(ctx: Context, flags: CiFlags, named: string | undefined): Promise<void> {
  const { config, api, workflow } = await connect(ctx, flags);
  const paused = (await requireConnection(config, api)).branches.filter((b) => b.paused).map((b) => b.environment);
  let environment = named ?? paused[0];
  if (environment === undefined) {
    if (ctx.out.json) return printJson(ctx.out, { ok: true, resumed: null });
    return ui(ctx.out).ok(`Nothing is paused for ${config.game}`);
  }
  if (!named && paused.length > 1) {
    if (!ctx.prompt) throw new UsageError(`Several environments are paused: name one (${paused.join(", ")}).`);
    environment = paused[await ctx.prompt.select("Which environment?", paused.map((label) => ({ label })))]!;
  }
  const github = await api.resume(environment);
  if (ctx.out.json) return printJson(ctx.out, github);
  const branch = github.branches.find((b) => b.environment === environment)?.branch;
  ui(ctx.out).ok(`Pushes to ${branch} deploy to ${environment} again`);
  ctx.out.err("Nothing was deployed now. The next push deploys, or start the workflow on GitHub.");
  if (workflow) ctx.out.err(workflowUrl(github.repository, workflow.file));
}

async function remove(ctx: Context, flags: CiFlags): Promise<void> {
  const u = ui(ctx.out);
  const { config, api, top, workflow } = await connect(ctx, flags);
  const github = await api.get();
  if (!github && !workflow) await requireConnection(config, api);
  if (!flags.yes) {
    const what = [github ? `disconnects ${github.repository}` : "", workflow ? `deletes ${workflow.file}${workflow.changed && !workflow.old ? " (you changed this file)" : ""}` : ""].filter(Boolean).join(" and ");
    if (!ctx.prompt) throw new UsageError(`This ${what}. Run again with --yes to confirm.`);
    if (!(await ctx.prompt.confirm(`This ${what}. Go on?`, false))) throw new CliError("Cancelled. Nothing was changed.");
  }
  if (github) {
    await api.delete();
    u.ok(`Exwave no longer accepts deploys from ${github.repository}`);
  }
  if (workflow) {
    rmSync(join(top!, workflow.file));
    u.ok(`Deleted ${workflow.file}`);
  }
  if (ctx.out.json) return printJson(ctx.out, { ok: true, disconnected: Boolean(github), workflow_file: workflow?.file ?? null });
  u.info("What is live stays live");
  ctx.out.err("");
  if (workflow) ctx.out.err("Next: commit this deletion, then push it to every branch that has the file. Until then, its runs fail on GitHub.");
  else ctx.out.err("No workflow file here. If the repository has one, delete it too: its next run would fail.");
}
