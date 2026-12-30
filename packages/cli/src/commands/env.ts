import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { relative, resolve } from "node:path";
import { type Config, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { environmentNamed, pickEnvironment, PRODUCTION } from "../environments.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import type { GameEnvironment } from "../nexus.js";
import { printJson, table } from "../output.js";
import { clearProjectEnv, readProjectEnv, writeProjectEnv } from "../project.js";
import { bindRemote } from "../remote.js";
import { runValues, type Variable } from "../run-values.js";
import { ui } from "../ui/print.js";
import { parseDotenv } from "../validate.js";
import { targetName, type TaskFlags } from "./target.js";

/** The game itself, for commands about its environments. */
async function gameOf(ctx: Context, flags: TaskFlags): Promise<Config> {
  // Not --env: these commands name the environment themselves.
  const config = loadConfig(ctx.cwd, { ...ctx.env, EXWAVE_ENV: undefined }, { platform: flags.platform });
  if (config.gameFrom === "envs") Object.assign(config, { platform: config.project?.game, game: config.project?.game, gameFrom: "project" });
  await bindRemote(ctx, config, flags, { scope: "game" });
  if (!config.bound?.account) throw new CliError("You are not logged in. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  return config;
}

const environmentsOf = (config: Config) => config.bound!.account!.api.environments(config.platform!);

/** `exwave env list`: the game's environments, and the one this folder uses. */
export async function envList(ctx: Context, flags: TaskFlags): Promise<void> {
  const config = await gameOf(ctx, flags);
  const envs = await environmentsOf(config);
  const others = envs.filter((e) => !e.isProduction);
  const named = ctx.env.EXWAVE_ENV || config.choice?.name;
  const used = named ?? (others.length === 1 && !ctx.env.CI ? others[0]!.name : others.length === 0 ? PRODUCTION : undefined);
  if (ctx.out.json) {
    return printJson(ctx.out, { data: envs.map((e) => ({ name: e.name, id: e.platformId, slug: e.slug, state: e.state, created_at: e.createdAt, used_here: e.name === used })) });
  }
  ctx.out.out(table([["", "NAME", "SLUG", "CREATED", ""], ...envs.map((e) => [e.name === used ? "*" : "", e.name, e.slug, e.createdAt.slice(0, 10), e.state === "deleting" ? "being deleted" : ""])]).join("\n"));
  if (used) ctx.out.err(`* used here${ctx.env.EXWAVE_ENV ? " (from EXWAVE_ENV)" : config.choice ? " (from exwave use)" : ""}.`);
  else ctx.out.err("None is chosen here: the next command asks. Choose one with: exwave use <name>");
  if (others.length === 0) ctx.out.err("Create one, such as dev, with: exwave env create dev");
}

/** `exwave env create <name>`. */
export async function envCreate(ctx: Context, name: string | undefined, flags: TaskFlags): Promise<void> {
  if (!name) throw new UsageError("Name the environment: exwave env create dev");
  const config = await gameOf(ctx, flags);
  const env = await config.bound!.account!.api.createEnvironment(config.platform!, name);
  if (ctx.out.json) return printJson(ctx.out, { name: env.name, id: env.platformId, slug: env.slug, state: env.state, created_at: env.createdAt });
  const u = ui(ctx.out);
  u.ok(`Created ${env.name} in ${config.game}. It starts empty.`);
  u.line(`Use it in this folder: ${u.c.code(`exwave use ${env.name}`)}`);
}

/** How long `env delete` waits for game servers to stop. */
const DELETE_TRIES = 120;

/** `exwave env delete <name>`. */
export async function envDelete(ctx: Context, name: string | undefined, flags: TaskFlags & { yes?: boolean }): Promise<void> {
  if (!name) throw new UsageError("Name the environment: exwave env delete <name>");
  const config = await gameOf(ctx, flags);
  const { api } = config.bound!.account!;
  const envs = await environmentsOf(config);
  // One that is being deleted already: go on with it, without asking again.
  const going = envs.some((e) => e.name === name && e.state === "deleting");
  if (!going) environmentNamed(envs, name, config.game!);
  if (name === PRODUCTION) throw new UsageError(`production is ${config.game} itself. To delete the whole game, use Nexus.`);
  if (!going && !flags.yes) {
    const what = `This deletes ${name} of ${config.game} with its game servers, database, functions, files and players. It cannot be undone.`;
    if (!ctx.prompt) throw new UsageError(`${what} Pass --yes to confirm.`);
    if (!(await ctx.prompt.confirm(`${what} Delete it?`, false))) throw new CliError("Cancelled: nothing was deleted.");
  }
  const u = ui(ctx.out);
  let deleted = await api.deleteEnvironment(config.platform!, name);
  if (!deleted) {
    const spin = u.spinner(`Waiting for ${name}'s game servers to stop`);
    try {
      for (let i = 0; i < DELETE_TRIES && !deleted; i++) {
        await ctx.sleep(5000);
        deleted = await api.deleteEnvironment(config.platform!, name).catch((e: unknown) => {
          if (e instanceof CliError && e.apiError?.code === "environment_not_found") return true;
          throw e;
        });
      }
    } finally {
      spin.stop();
    }
  }
  if (!deleted) throw new CliError(`${name} is still being deleted: its game servers are stopping. Run this again later to finish.`, EXIT.unavailable);
  if (readProjectEnv(ctx.cwd)?.value.environment === name && config.gameFrom === "project") clearProjectEnv(ctx.cwd);
  if (ctx.out.json) printJson(ctx.out, { name, state: "deleted" });
  else u.ok(`Deleted ${name} of ${config.game}`);
}

/** `exwave use [name] [--clear]`: the environment this folder uses, kept in `.exwave/env.json`. */
export async function use(ctx: Context, name: string | undefined, flags: TaskFlags & { clear?: boolean }): Promise<void> {
  if (flags.clear) {
    const path = clearProjectEnv(ctx.cwd);
    ctx.out.out(path ? `Removed ${relative(ctx.cwd, path) || path}. This folder has no chosen environment any more.` : "This folder had no chosen environment.");
    return;
  }
  if (flags.env) throw new UsageError(`Name the environment without --env: exwave use ${flags.env}`);
  if (!name && !ctx.prompt) throw new UsageError("Name the environment: exwave use <name>. exwave env list shows them.");
  const config = await gameOf(ctx, flags);
  let chosen = name;
  // exwave.toml can say that another game stands for this name.
  if (!name || !config.project?.envs?.[name]?.game) {
    const envs = await environmentsOf(config);
    chosen = (name ? environmentNamed(envs, name, config.game!) : await pickEnvironment(ctx, envs.filter((e: GameEnvironment) => e.state === "active"))).name;
  }
  const organization = (await config.bound!.account!.organization()).slug;
  const path = writeProjectEnv(ctx.cwd, { organization, environment: chosen! });
  ctx.out.out(`This folder uses ${chosen} of ${config.game} (saved in ${relative(ctx.cwd, path) || path}, which Git ignores).`);
}

export interface RunFlags extends TaskFlags {
  /** Sign-in and functions from `exwave auth serve` and `exwave functions serve` on this computer. */
  local?: boolean;
}

/** The variables `[run]` names, with the chosen environment's values. */
async function resolveRun(ctx: Context, flags: RunFlags): Promise<{ config: Config; variables: Variable[] }> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  const run = config.project?.run;
  if (!run || Object.keys(run).length === 0) {
    throw new CliError(
      `${config.project ? `${PROJECT_FILE} has no [run] section` : `No ${PROJECT_FILE} here (run exwave init)`}. It names the variables your app reads. For example:\n\n[run]\nEXWAVE_PUBLISHABLE_KEY = "publishable_key"\nEXWAVE_FUNCTIONS_URL = "functions_url"\nDATABASE_URL = "database_url"`,
      EXIT.usage,
    );
  }
  await bindRemote(ctx, config, flags);
  return { config, variables: await runValues(ctx, config, run, Boolean(flags.local)) };
}

/** The command's environment: the shell's, with the env's variables on top. */
export function mergeEnvironment(
  inherited: NodeJS.ProcessEnv,
  variables: Variable[],
  from: string,
): { env: NodeJS.ProcessEnv; warnings: string[] } {
  const env: NodeJS.ProcessEnv = { ...inherited };
  const warnings: string[] = [];
  for (const v of variables) {
    const old = inherited[v.name];
    if (old !== undefined && old !== v.value) warnings.push(`${v.name} from ${from} replaces the value set in your shell.`);
    env[v.name] = v.value;
  }
  return { env, warnings };
}

/** Runs a command with stdio inherited, forwarding signals and passing the exit code through. */
export function runChild(command: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const [file, ...args] = command;
    const child = spawn(file!, args, { stdio: "inherit", env, cwd, shell: process.platform === "win32" });
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const forward = (signal: NodeJS.Signals) => {
      if (!child.killed) child.kill(signal);
    };
    for (const s of signals) process.on(s, forward);
    const cleanup = () => {
      for (const s of signals) process.off(s, forward);
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      cleanup();
      reject(err.code === "ENOENT" ? new CliError(`Command not found: ${file}`, 127) : err);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      resolvePromise(code ?? (signal ? 128 + (constants.signals[signal] ?? 1) : 1));
    });
  });
}

/** `exwave run [--env name] [--local] -- <cmd>`. */
export async function runWithEnv(ctx: Context, command: string[], flags: RunFlags): Promise<number> {
  if (command.length === 0) throw new CliError("Nothing to run. Usage: exwave run [--env <name>] [--local] -- <command> [args…]", EXIT.usage);
  const { config, variables } = await resolveRun(ctx, flags);
  ui(ctx.out).info(`Running with ${targetName(config)}${flags.local ? ", local sign-in and functions" : ""}`);
  const merged = mergeEnvironment(ctx.env, variables, targetName(config));
  for (const w of merged.warnings) ctx.out.err(`Warning: ${w}`);
  return runChild(command, merged.env, ctx.cwd);
}

function formatValue(value: string): string {
  if (/^[A-Za-z0-9_\-.:/@%+=,~]*$/.test(value)) return value;
  if (!value.includes("'") && !value.includes("\n")) return `'${value}'`;
  return `"${value.replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

const LINE_KEY = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/**
 * Merges variables into dotenv text: changed keys are rewritten in place, new keys are
 * appended, every other line is kept as it is.
 */
export function mergeDotenv(
  text: string,
  variables: { name: string; value: string }[],
): { text: string; added: string[]; changed: string[] } {
  const current = parseDotenv(text);
  const lines = text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const added: string[] = [];
  const changed: string[] = [];
  for (const v of variables) {
    if (!(v.name in current)) {
      added.push(v.name);
      lines.push(`${v.name}=${formatValue(v.value)}`);
      current[v.name] = v.value;
      continue;
    }
    if (current[v.name] === v.value) continue;
    changed.push(v.name);
    for (let i = 0; i < lines.length; i++) {
      const m = LINE_KEY.exec(lines[i]!);
      if (m?.[2] === v.name) lines[i] = `${m[1] ?? ""}${v.name}=${formatValue(v.value)}`;
    }
    current[v.name] = v.value;
  }
  return { text: lines.length ? `${lines.join("\n")}\n` : "", added, changed };
}

/** `exwave env write [--env name] [--local] [--file .env] [--yes]`. */
export async function envWrite(ctx: Context, flags: RunFlags & { file?: string; yes?: boolean }): Promise<void> {
  const path = resolve(ctx.cwd, flags.file ?? ".env");
  const shown = relative(ctx.cwd, path) || path;
  const { config, variables } = await resolveRun(ctx, flags);
  const from = targetName(config);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const merged = mergeDotenv(before, variables);
  if (merged.added.length + merged.changed.length === 0) {
    ctx.out.out(`${shown} already has the ${variables.length} variable(s) of ${from}.`);
    return;
  }
  ctx.out.err(`${from} would change ${shown}:`);
  for (const n of merged.added) ctx.out.err(`  + ${n}`);
  for (const n of merged.changed) ctx.out.err(`  ~ ${n}`);
  if (!flags.yes) {
    if (!ctx.prompt) throw new CliError("Not written: pass --yes to write without asking.");
    if (!(await ctx.prompt.confirm(`Write ${shown}?`))) throw new CliError("Not written.");
  }
  writeFileSync(path, merged.text, existsSync(path) ? undefined : { mode: 0o600 });
  ctx.out.out(`Wrote ${merged.added.length + merged.changed.length} variable(s) to ${shown}. Keep it out of git if it holds a PostgreSQL URL.`);
}
