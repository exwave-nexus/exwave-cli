import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { relative, resolve } from "node:path";
import type { Context } from "../context.js";
import {
  choose,
  envLabel,
  type ListedEnvironment,
  listEnvironments,
  matchEnvironments,
  requestedEnvironment,
  requireAccounts,
  resolveEnvironment,
  selectEnvironment,
} from "../environments.js";
import { CliError } from "../errors.js";
import { checkLocalReferences } from "../local-check.js";
import { describeUnusable, type ResolvedVariable } from "../nexus.js";
import { table } from "../output.js";
import { clearProjectEnv, writeProjectEnv } from "../project.js";
import { parseDotenv } from "../validate.js";

export interface EnvFlags {
  env?: string;
  org?: string;
}

function defaults(e: ListedEnvironment): string {
  return [e.isUserDefault ? "mine" : "", e.isOrgDefault ? "org" : ""].filter(Boolean).join(", ");
}

/** `exwave env list`: usable and unusable envs, the defaults, and the one this project uses. */
export async function envList(ctx: Context, flags: EnvFlags): Promise<void> {
  const list = await requireAccounts(ctx);
  let envs = await listEnvironments(ctx, list);
  if (flags.org) envs = envs.filter((e) => e.org.slug === flags.org || e.org.id === flags.org);
  if (ctx.out.json) {
    ctx.out.out(JSON.stringify({ data: envs.map(({ account, ...e }) => e) }, null, 2));
    return;
  }
  if (envs.length === 0) {
    ctx.out.out("No environments yet. Create one in Nexus, on your organization's Environments page.");
    return;
  }
  const request = requestedEnvironment(ctx, { org: flags.org });
  const match = matchEnvironments(envs, request);
  const current = match.candidates.length === 1 ? match.candidates[0] : undefined;
  const rows = [...envs]
    .sort((a, b) => a.org.slug.localeCompare(b.org.slug) || a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name))
    .map((e) => [
      e === current ? "*" : "",
      e.name,
      e.org.slug,
      e.owner === "user" ? "personal" : "org",
      defaults(e),
      e.usable ? "usable" : `not usable: ${describeUnusable(e.unusableReason)}`,
    ]);
  ctx.out.out(table([["", "NAME", "ORGANIZATION", "OWNER", "DEFAULT", "STATUS"], ...rows]).join("\n"));
  if (current) {
    ctx.out.err(`* used here (${request.source === "default" ? "default" : `from ${request.source}`}).`);
  }
}

/** `exwave env show [name]`: the references, without values. */
export async function envShow(ctx: Context, name: string | undefined, flags: EnvFlags): Promise<void> {
  const e = (await selectEnvironment(ctx, { ...flags, env: name ?? flags.env }, { allowUnusable: true }))!;
  if (ctx.out.json) {
    const { account, ...rest } = e;
    ctx.out.out(JSON.stringify(rest, null, 2));
    return;
  }
  ctx.out.out(`${e.name}: ${e.owner === "user" ? "personal" : "org"} env of ${e.org.slug}${defaults(e) ? ` (default: ${defaults(e)})` : ""}`);
  if (e.description) ctx.out.out(e.description);
  if (!e.usable) ctx.out.out(`Not usable by you: ${describeUnusable(e.unusableReason)}`);
  if (e.references.length === 0) {
    ctx.out.out("No references.");
    return;
  }
  ctx.out.out(
    table([
      ["VARIABLE", "KIND", "PLATFORM", "TARGET", "ROLE"],
      ...e.references.map((r) => [
        r.variableName,
        r.kind,
        r.platform.slug,
        r.target === "local" ? `local:${r.localPort ?? (r.kind === "publishable_key" ? 4010 : 9000)}` : "exwave",
        r.postgresqlRole ?? "",
      ]),
    ]).join("\n"),
  );
}

/** `exwave use [name] [--clear]`: picks this project's env, in `.exwave/env.json`. */
export async function use(ctx: Context, name: string | undefined, flags: EnvFlags & { clear?: boolean }): Promise<void> {
  if (flags.clear) {
    const path = clearProjectEnv(ctx.cwd);
    ctx.out.out(path ? `Removed ${relative(ctx.cwd, path) || path}. This project uses the default env again.` : "This project had no env set.");
    return;
  }
  let chosen: ListedEnvironment;
  if (name) {
    chosen = (await selectEnvironment(ctx, { env: name, org: flags.org }))!;
  } else {
    if (!ctx.prompt) throw new CliError("Name the env: exwave use <name>. See exwave env list.");
    const list = await requireAccounts(ctx);
    let envs = (await listEnvironments(ctx, list)).filter((e) => e.usable);
    if (flags.org) envs = envs.filter((e) => e.org.slug === flags.org || e.org.id === flags.org);
    // Hide an org env shadowed by a personal env with the same name.
    envs = envs.filter((e) => e.owner === "user" || !envs.some((p) => p.owner === "user" && p.name === e.name && p.org.id === e.org.id));
    if (envs.length === 0) throw new CliError("You have no usable environments. Create one in Nexus.");
    chosen = await choose(ctx, envs, envLabel, "Which env should this project use", "");
  }
  const path = writeProjectEnv(ctx.cwd, { organization: chosen.org.slug, environment: chosen.name });
  ctx.out.out(`This project now uses env ${chosen.name} of ${chosen.org.slug} (saved in ${relative(ctx.cwd, path) || path}).`);
}

async function resolveWithChecks(ctx: Context, flags: EnvFlags, command: string) {
  const env = (await selectEnvironment(ctx, flags))!;
  const resolved = await resolveEnvironment(ctx, env, command);
  for (const w of await checkLocalReferences(ctx.fetch, resolved.variables, env.name)) ctx.out.err(`Warning: ${w}`);
  return { env, resolved };
}

/** The command's environment: the shell's, with the env's variables on top. */
export function mergeEnvironment(
  inherited: NodeJS.ProcessEnv,
  variables: ResolvedVariable[],
  envName: string,
): { env: NodeJS.ProcessEnv; warnings: string[] } {
  const env: NodeJS.ProcessEnv = { ...inherited };
  const warnings: string[] = [];
  for (const v of variables) {
    const old = inherited[v.name];
    if (old !== undefined && old !== v.value) warnings.push(`${v.name} from env ${envName} replaces the value set in your shell.`);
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

/** `exwave run [--env name] -- <cmd>`. */
export async function runWithEnv(ctx: Context, command: string[], flags: EnvFlags): Promise<number> {
  if (command.length === 0) throw new CliError("Nothing to run. Usage: exwave run [--env <name>] -- <command> [args…]");
  const { env, resolved } = await resolveWithChecks(ctx, flags, "run");
  const merged = mergeEnvironment(ctx.env, resolved.variables, env.name);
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

/** `exwave env write [--env name] [--file .env] [--yes]`. */
export async function envWrite(ctx: Context, flags: EnvFlags & { file?: string; yes?: boolean }): Promise<void> {
  const path = resolve(ctx.cwd, flags.file ?? ".env");
  const shown = relative(ctx.cwd, path) || path;
  const { env, resolved } = await resolveWithChecks(ctx, flags, "env write");
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const merged = mergeDotenv(before, resolved.variables);
  if (merged.added.length + merged.changed.length === 0) {
    ctx.out.out(`${shown} already has env ${env.name}'s ${resolved.variables.length} variable(s).`);
    return;
  }
  ctx.out.err(`Env ${env.name} would change ${shown}:`);
  for (const n of merged.added) ctx.out.err(`  + ${n}`);
  for (const n of merged.changed) ctx.out.err(`  ~ ${n}`);
  if (!flags.yes) {
    if (!ctx.prompt) throw new CliError("Not written: pass --yes to write without asking.");
    if (!(await ctx.prompt.confirm(`Write ${shown}?`))) throw new CliError("Not written.");
  }
  writeFileSync(path, merged.text, existsSync(path) ? undefined : { mode: 0o600 });
  ctx.out.out(`Wrote ${merged.added.length + merged.changed.length} variable(s) to ${shown}. Keep it out of git if it holds a PostgreSQL URL.`);
}

