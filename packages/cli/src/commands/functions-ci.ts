import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { type GithubConnection, GithubConnectionApi } from "../ci/connection.js";
import {
  buildFiles,
  findRepository,
  folderInRepo,
  mainBranch,
  REPOSITORY_NAME,
  type Repository,
  suggestDirectory,
  suggestFunctionsFolder,
  suggestInstall,
  validBranch,
} from "../ci/repository.js";
import { findWorkflow, openWorkflow, type Workflow, type WorkflowFile, workflowText } from "../ci/workflow.js";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { accounts, forEachAccount } from "../accounts.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { git } from "../git.js";
import type { PlatformSummary } from "../nexus.js";
import { printJson, table } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { listLocalFunctions } from "./bundle.js";
import { ago } from "./status.js";
import { targetName, type TaskFlags } from "./target.js";

export const CI_HELP = `exwave functions ci: deploy the functions on every push to GitHub

  functions ci setup     Let one branch of this repository deploy, and write the workflow file
  functions ci status    The repository, the branch and the last deploy
  functions ci resume    Start automatic deploys again after a rollback
  functions ci remove    Stop: delete the rule in Exwave and the workflow file

setup looks at the project and suggests an answer to each question. To give the answers yourself:
  --game <slug>          The game (default: game in exwave.toml)
  --branch <name>        The branch that deploys the functions
  --folder <path>        The functions folder, from the top of the repository
  --directory <path>     The folder where the commands run
  --install <command>    The command that installs the packages, or none
  --build <command>      The command to run before the deploy, or none
  --shared <path>        Another folder that the functions use code from (repeatable), or none
  --repository <o/name>  The GitHub repository (default: from the Git remote)
  -y, --yes              Accept the suggestions
  --force                Replace a workflow file you changed, or a rule for another repository

Run setup again to change an answer. remove asks first, or needs --yes.`;

export interface CiFlags extends TaskFlags {
  branch?: string;
  folder?: string;
  directory?: string;
  install?: string;
  build?: string;
  shared?: string[];
  repository?: string;
  yes?: boolean;
  force?: boolean;
}

const NEXT_DEPLOY = "The next push deploys. To deploy now, start the workflow on GitHub.";
const workflowUrl = (repository: string, file: string) => `https://github.com/${repository}/actions/workflows/${posix.basename(file)}`;

/** `exwave functions ci setup|status|resume|remove`. */
export async function functionsCi(ctx: Context, args: string[], flags: CiFlags): Promise<number> {
  const [command, ...more] = args;
  if (!command) {
    ctx.out.out(CI_HELP);
    return EXIT.ok;
  }
  const commands: Record<string, (ctx: Context, flags: CiFlags) => Promise<void>> = { setup, status, resume, remove };
  const run = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!run) throw new UsageError(`Unknown command "functions ci ${command}". See: exwave functions ci --help`);
  if (more.length > 0) throw new UsageError(`exwave functions ci ${command} takes flags only, not "${more.join(" ")}". See: exwave functions ci --help`);
  await run(ctx, flags);
  return EXIT.ok;
}

/** The game: named by a flag, the environment or exwave.toml, or else picked from a list. */
async function pickGame(ctx: Context, config: Config, flags: CiFlags): Promise<PlatformSummary> {
  const list = await accounts(ctx);
  if (config.platform) {
    await bindRemote(ctx, config, flags, { fallback: "production" });
    const { game, slug, account } = config.bound!;
    const platform = { ...game, id: config.platform!, slug };
    if (!account || !UUID.test(platform.slug)) return platform;
    // An API key takes a UUID as it is: ask for the name, which the workflow file shows.
    const all = await account.api.platforms().catch(() => []);
    return all.find((p) => p.id.toLowerCase() === config.platform) ?? platform;
  }
  if (list.length === 0) throw new CliError("You are not logged in. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  const results = await forEachAccount(ctx, list, async (a) => ({ org: await a.organization(), games: await a.api.platforms() }));
  const games = results
    .filter((r) => !flags.org || r.value.org.slug === flags.org || r.value.org.id === flags.org)
    .flatMap((r) => r.value.games.map((game) => ({ game, org: r.value.org, key: r.account.key })));
  if (games.length === 0) throw new CliError("You have no game yet. Create one with: exwave init", EXIT.notFound);
  let i = 0;
  if (ctx.prompt) {
    i = await ctx.prompt.select("Which game?", games.map((g) => ({ label: g.game.name, hint: results.length > 1 ? `${g.org.slug}/${g.game.slug}` : g.game.slug })));
  } else if (games.length > 1 || !flags.yes) {
    throw new UsageError(`Pass --game <slug> (one of: ${games.map((g) => g.game.slug).join(", ")}), or set game in ${PROJECT_FILE}.`);
  }
  const { game, key } = games[i]!;
  config.platform = game.id.toLowerCase();
  config.apiKey ??= key;
  return game;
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

  async get<T>(flag: string, given: string | undefined, question: string, suggestion: string | undefined, read: Read<T>): Promise<T> {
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
    if (suggestion === undefined) throw new UsageError(`Pass ${flag}: there is nothing to suggest here.`);
    if (!this.yes) this.missing.push(`${flag} ${/^[\w./-]+$/.test(suggestion) ? suggestion : JSON.stringify(suggestion)}`);
    return this.accept(flag, suggestion, read);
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
  if (!repo) throw new CliError("This folder is not in a Git repository. Run this in the repository that holds your functions.", EXIT.usage);
  if (flags.repository !== undefined && !REPOSITORY_NAME.test(flags.repository)) throw new UsageError("--repository takes owner/name, for example my-studio/space-game.");
  const github = flags.repository ?? repo.github;
  if (!github) throw new CliError("This repository has no remote on github.com. Add one with git remote add, or pass --repository <owner/name>.", EXIT.usage);
  return { top: repo.top, github };
}

/** Asks before something is replaced. Without a question, only --force allows it. */
async function confirmReplace(ctx: Context, flags: CiFlags, what: string): Promise<void> {
  if (flags.force) return;
  if (!ctx.prompt || flags.yes) throw new CliError(`${what} Nothing was changed. Pass --force to replace it.`, EXIT.conflict);
  if (!(await ctx.prompt.confirm(`${what} Replace it?`, false))) throw new CliError("Cancelled. Nothing was changed.");
}

async function setup(ctx: Context, flags: CiFlags): Promise<void> {
  const u = ui(ctx.out);
  const { top, github: repository } = requireRepository(ctx, flags);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  const game = await pickGame(ctx, config, flags);
  const api = new GithubConnectionApi(ctx, config);
  // Read first: a missing permission shows before the questions.
  const rule = await api.get();
  const existing: WorkflowFile | undefined = findWorkflow(top, config.platform!) ?? openWorkflow(top, `.github/workflows/exwave-${game.slug}.yml`);
  // The answers of the last setup are the suggestions of this one.
  const before: Partial<Workflow> = existing?.workflow.gameId === config.platform ? existing!.workflow : {};

  const folder: Read<string> = (typed) => {
    const value = folderInRepo(top, ctx.cwd, typed);
    return value ? { value } : { error: `There is no folder "${typed}" in this repository.` };
  };
  const still = (path: string | undefined) => (path !== undefined && "value" in folder(path) ? path : undefined);

  const answers = new Answers(ctx, Boolean(flags.yes));
  const branch = await answers.get<string>("--branch", flags.branch, "Which branch deploys the functions?", before.branch ?? mainBranch(top), (typed) =>
    validBranch(top, typed.trim()) ? { value: typed.trim() } : { error: `"${typed}" is not a branch name.` },
  );
  const functions = await answers.get(
    "--folder",
    flags.folder,
    "Where are the functions?",
    still(before.functions) ?? still(suggestFunctionsFolder(top, config.root, config.project?.functions?.folder)),
    folder,
  );
  const directory = await answers.get("--directory", flags.directory, "In which folder must the commands run?", still(before.directory) ?? suggestDirectory(top, functions), folder);
  const install = await answers.get("--install", flags.install, "Which command installs the packages?", (before.install ?? suggestInstall(top, directory)) || NONE, oneCommand);
  const build = await answers.get("--build", flags.build, "Which build command must run before the deploy?", before.build || NONE, oneCommand);
  const shared = await answers.get(
    "--shared",
    flags.shared?.join(","),
    "Do the functions use code from other folders?",
    before.shared?.filter((f) => still(f)).join(", ") || NONE,
    (typed) => {
      const found = new Set<string>();
      if (typed.trim().toLowerCase() === NONE) return { value: [] };
      for (const name of typed.split(",").map((t) => t.trim()).filter(Boolean)) {
        const r = folder(name);
        if ("error" in r) return r;
        if (r.value !== functions) found.add(r.value);
      }
      return { value: [...found] };
    },
  );
  answers.finish();

  const file = existing?.file ?? `.github/workflows/exwave-${game.slug}.yml`;
  const text = workflowText(
    {
      gameName: game.name,
      gameId: config.platform!,
      branch,
      files: buildFiles(top, functions, directory),
      functions,
      shared,
      directory,
      install,
      build,
      runner: before.runner,
      timeout: before.timeout,
    },
    file,
  );
  const same = existing?.text.replace(/\r\n/g, "\n") === text;
  if (existing && !same && before.gameId === undefined) await confirmReplace(ctx, flags, `${file} exists and is not this game's workflow.`);
  else if (existing?.changed && !same) await confirmReplace(ctx, flags, `${file} was changed since the last setup.`);
  if (rule && rule.repository.toLowerCase() !== repository.toLowerCase()) {
    await confirmReplace(ctx, flags, `${game.name} accepts deploys from another repository, ${rule.repository}.`);
  }

  if (listLocalFunctions({ ...config, functionsDir: join(top, functions) }).length === 0) u.warn(`${functions} holds no function yet. Create one with: exwave functions new <name>`);
  u.info(`Every person who can push to ${branch} on ${repository} can change the functions of ${game.name}`);
  const saved = await api.put({ repository, branch, functions_folder: functions });
  u.ok(`Exwave now accepts deploys from ${repository}, branch ${branch}`);
  if (!same) {
    mkdirSync(dirname(join(top, file)), { recursive: true });
    writeFileSync(join(top, file), text);
  }
  u.ok(same ? `${file} is up to date` : `${existing ? "Updated" : "Created"} ${file}`);
  if (saved.paused) u.warn("Automatic deploys are paused since a rollback. Start them again with: exwave functions ci resume");

  if (ctx.out.json) {
    printJson(ctx.out, { game: { id: config.platform, slug: game.slug, name: game.name }, connection: saved, workflow_file: file, written: !same });
  } else if (git(top, ["status", "--porcelain", "--", file])) {
    ctx.out.err("");
    ctx.out.err(`Next: commit this file on the branch ${branch}, then push.`);
  }
}

async function connect(ctx: Context, flags: CiFlags): Promise<{ config: Config; api: GithubConnectionApi; top: string | undefined; workflow: WorkflowFile | undefined }> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  await bindRemote(ctx, config, flags, { fallback: "production" });
  const api = new GithubConnectionApi(ctx, config);
  const top = findRepository(ctx.cwd)?.top;
  return { config, api, top, workflow: top ? findWorkflow(top, config.platform!) : undefined };
}

async function requireRule(config: Config, api: GithubConnectionApi): Promise<GithubConnection> {
  const rule = await api.get();
  if (rule) return rule;
  const e = new CliError(`${targetName(config)} has no automatic deploys from GitHub. Set them up with: exwave functions ci setup`, EXIT.notFound);
  e.apiError = { code: "github_not_connected", message: e.message, status: 404 };
  throw e;
}

async function status(ctx: Context, flags: CiFlags): Promise<void> {
  const { config, api, workflow } = await connect(ctx, flags);
  const rule = await requireRule(config, api);
  if (ctx.out.json) return printJson(ctx.out, { ...rule, workflow_file: workflow?.file ?? null });
  const last = rule.last_deploy;
  const rows = [
    ["Game", targetName(config)],
    ["Repository", rule.repository],
    ["Branch", rule.branch],
    ["Functions", rule.functions_folder],
    ["Deploys", rule.paused ? "paused since a rollback" : "on every push"],
    ["Last deploy", last ? `${last.commit.slice(0, 12)}, ${ago(last.created_at)}` : "none yet"],
    ...(last ? [["GitHub logs", last.run_url]] : []),
    ["Workflow file", workflow?.file ?? "not in this folder's repository"],
  ];
  ctx.out.out(table(rows).join("\n"));
  if (rule.paused) ctx.out.err("Start automatic deploys again with: exwave functions ci resume");
}

async function resume(ctx: Context, flags: CiFlags): Promise<void> {
  const { config, api, workflow } = await connect(ctx, flags);
  await requireRule(config, api);
  const rule = await api.resume();
  if (ctx.out.json) return printJson(ctx.out, rule);
  ui(ctx.out).ok(`Automatic deploys are on for ${targetName(config)}, from ${rule.repository}, branch ${rule.branch}`);
  ctx.out.err(NEXT_DEPLOY);
  if (workflow) ctx.out.err(workflowUrl(rule.repository, workflow.file));
}

async function remove(ctx: Context, flags: CiFlags): Promise<void> {
  const u = ui(ctx.out);
  const { config, api, top, workflow } = await connect(ctx, flags);
  const rule = await api.get();
  if (!rule && !workflow) await requireRule(config, api);
  if (!flags.yes) {
    const what = [rule ? `the rule for ${rule.repository}, branch ${rule.branch}` : "", workflow ? `${workflow.file}${workflow.changed ? " (you changed this file)" : ""}` : ""].filter(Boolean).join(" and ");
    if (!ctx.prompt) throw new UsageError(`This deletes ${what}. Run again with --yes to confirm.`);
    if (!(await ctx.prompt.confirm(`Delete ${what}?`, false))) throw new CliError("Cancelled. Nothing was changed.");
  }
  if (rule) {
    await api.delete();
    u.ok(`Exwave no longer accepts deploys from ${rule.repository}`);
  }
  if (workflow) {
    rmSync(join(top!, workflow.file));
    u.ok(`Deleted ${workflow.file}`);
  }
  if (ctx.out.json) return printJson(ctx.out, { ok: true, rule_deleted: Boolean(rule), workflow_file: workflow?.file ?? null });
  u.info("The functions that are live stay live");
  if (workflow) {
    ctx.out.err("");
    ctx.out.err(`Next: commit this deletion${rule ? ` on the branch ${rule.branch}` : ""}, then push.`);
  } else u.warn("No workflow file here. If the repository has one, delete it too: its next run would fail.");
}

/**
 * After exwave deploy: one line about automatic deploys, in a GitHub repository when the
 * game has no rule yet. It must never slow down or fail a deploy that worked.
 */
export async function suggestCi(ctx: Context, config: Config): Promise<void> {
  if (ctx.out.json || ctx.env.CI) return;
  try {
    const repo = findRepository(ctx.cwd);
    if (!repo?.github || findWorkflow(repo.top, config.platform!)) return;
    if (await new GithubConnectionApi(ctx, config).get(AbortSignal.timeout(3000))) return;
    ctx.out.err("Deploy functions on every push: exwave functions ci setup");
  } catch {
    // Not reachable, or no permission: no hint.
  }
}
