import { parseArgs } from "node:util";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson } from "../output.js";
import {
  AGENTS,
  type Agent,
  agentById,
  CLAUDE_CONNECTORS_URL,
  DEFAULT_MCP_URL,
  type Place,
  type Result,
  type Scope,
  type System,
  shortPath,
  systemFor,
} from "./agents.js";
import { type Ask, canAsk, promptAsk, type Style, style } from "./terminal.js";

/**
 * exwave mcp: connects the AI agents on this machine to the Exwave MCP server. Only the
 * server's URL is written, never a key: each agent signs in with OAuth the first time.
 *
 *   exwave mcp setup  [--agent a,b] [--project | --global] [--yes]
 *   exwave mcp status [--json]
 *   exwave mcp remove [--agent a,b] [--project | --global] [--yes]
 *   exwave mcp url
 */

export const MCP_HELP = `exwave mcp: connect your AI agents to Exwave

Usage:
  exwave mcp setup     Find your agents, pick which to connect, and add Exwave to them
  exwave mcp status    Which agents have Exwave, for every project or this one
  exwave mcp remove    Take Exwave out of the agents you pick
  exwave mcp url       Print the server URL, for agents not listed here

Options:
  --agent <ids>        Comma-separated, skips the question: ${AGENTS.map((a) => a.id).join(", ")}
  --global             For every project on this machine
  --project            For this project only (the current folder)
  -y, --yes            No questions: the agents found, for every project unless --project
  --no-input           Never ask; fail and name the flag instead
  --json               Print the result as JSON (status, setup, remove)

Only the URL is written, never a key: each agent asks you to sign in the first time.
AGENTS.md and CLAUDE.md are never touched.`;

export interface McpDeps {
  sys?: System;
  ask?: Ask;
}

export interface SetupOptions {
  agents?: string[];
  scope?: Scope;
  yes?: boolean;
  noInput?: boolean;
}

export function mcpUrl(env: NodeJS.ProcessEnv): string {
  return (env.EXWAVE_MCP_URL || DEFAULT_MCP_URL).replace(/\/+$/, "");
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        agent: { type: "string", multiple: true },
        project: { type: "boolean" },
        global: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        "no-input": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(`${(e as Error).message}\n\n${MCP_HELP}`);
  }
}

function agentList(values: string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const ids = values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  for (const id of ids) {
    if (!agentById(id)) throw new UsageError(`Unknown agent "${id}". Known agents: ${AGENTS.map((a) => a.id).join(", ")}.`);
  }
  return [...new Set(ids)];
}

/** `exwave mcp …`: returns the exit code. */
export async function mcpCommand(ctx: Context, argv: string[], deps: McpDeps = {}): Promise<number> {
  const { values: v, positionals } = parse(argv);
  const [sub, ...extra] = positionals;
  if (v.help || sub === undefined || sub === "help") {
    ctx.out.out(MCP_HELP);
    return EXIT.ok;
  }
  if (extra.length > 0) throw new UsageError(`Unexpected "${extra.join(" ")}". See: exwave mcp --help`);
  if (v.project && v.global) throw new UsageError("Pass --project or --global, not both.");
  const scope: Scope | undefined = v.project ? "project" : v.global ? "global" : undefined;
  const options: SetupOptions = { agents: agentList(v.agent), scope, yes: v.yes, noInput: v["no-input"] };
  switch (sub) {
    case "url":
      ctx.out.out(ctx.out.json ? JSON.stringify({ url: mcpUrl(ctx.env) }) : mcpUrl(ctx.env));
      return EXIT.ok;
    case "status":
      return mcpStatus(ctx, deps);
    case "setup":
      return mcpSetup(ctx, options, deps);
    case "remove":
      return mcpRemove(ctx, options, deps);
    default:
      throw new UsageError(`Unknown command "exwave mcp ${sub}".\n\n${MCP_HELP}`);
  }
}

// ---- Status -------------------------------------------------------------------------------

interface AgentState {
  agent: Agent;
  detected: boolean;
  places: Place[];
}

function states(sys: System): AgentState[] {
  return AGENTS.map((agent) => ({
    agent,
    detected: agent.detect(sys),
    places: agent.inspect ? agent.scopes.map((s) => agent.inspect!(sys, s)) : [],
  }));
}

const scopeWords = (scope: Scope) => (scope === "global" ? "every project" : "this project");

function describe(sys: System, st: AgentState, url: string): { mark: "ok" | "warn" | "none"; text: string } {
  if (!st.agent.inspect) return { mark: "none", text: "added in the app (exwave mcp setup --agent claude-app shows how)" };
  const problems = st.places.filter((p) => p.problem);
  const on = st.places.filter((p) => p.configured);
  if (on.length > 0) {
    const where = on
      .map((p) => {
        const file = p.scope === "project" && p.path ? ` (${shortPath(sys, p.path)})` : "";
        const other = p.url && p.url !== url ? `, other URL ${p.url}` : "";
        return `${scopeWords(p.scope)}${file}${other}`;
      })
      .join(", ");
    return { mark: on.some((p) => p.url && p.url !== url) ? "warn" : "ok", text: where };
  }
  if (problems.length > 0) {
    const p = problems[0]!;
    return { mark: "warn", text: `${p.path ? shortPath(sys, p.path) : "its settings"} can't be read: ${p.problem}` };
  }
  return { mark: "none", text: st.detected ? "found, not connected" : "not found" };
}

function statusLines(sys: System, list: AgentState[], url: string, s: Style): string[] {
  const width = Math.max(...list.map((st) => st.agent.name.length));
  return list.map((st) => {
    const d = describe(sys, st, url);
    const mark = d.mark === "ok" ? s.green(s.sym.ok) : d.mark === "warn" ? s.yellow(s.sym.warn) : " ".repeat(s.sym.ok.length);
    const text = d.mark === "none" ? s.dim(d.text) : d.text;
    return `  ${mark} ${st.agent.name.padEnd(width)}   ${text}`;
  });
}

function placeJson(p: Place | undefined) {
  if (!p) return null;
  return { configured: p.configured, url: p.url ?? null, path: p.path ?? null, problem: p.problem ?? null };
}

export async function mcpStatus(ctx: Context, deps: McpDeps = {}): Promise<number> {
  const sys = deps.sys ?? systemFor(ctx.cwd, ctx.env);
  const url = mcpUrl(ctx.env);
  const list = states(sys);
  if (ctx.out.json) {
    printJson(ctx.out, {
      url,
      agents: list.map((st) => ({
        id: st.agent.id,
        name: st.agent.name,
        detected: st.detected,
        global: placeJson(st.places.find((p) => p.scope === "global")),
        project: placeJson(st.places.find((p) => p.scope === "project")),
      })),
    });
    return EXIT.ok;
  }
  const s = style(ctx);
  ctx.out.out(`Exwave MCP server: ${url}`);
  ctx.out.out("");
  for (const line of statusLines(sys, list, url, s)) ctx.out.out(line);
  return EXIT.ok;
}

// ---- Setup and remove -----------------------------------------------------------------------

function resultLine(sys: System, agent: Agent, r: Result, asked: Scope, s: Style): string[] {
  const where = r.path ? shortPath(sys, r.path) : scopeWords(r.scope) === "every project" ? "for every project" : "for this project";
  const inFile = r.path ? `in ${where}` : where;
  const fell = r.scope !== asked ? ` (${agent.name} has no per-project settings, so this is for every project)` : "";
  switch (r.outcome) {
    case "added":
      return [`  ${s.green(s.sym.ok)} ${agent.name}: added ${r.path ? `to ${where}` : where}${fell}`];
    case "updated":
      return [`  ${s.green(s.sym.ok)} ${agent.name}: updated the URL ${inFile}${fell}`];
    case "unchanged":
      return [`  ${s.green(s.sym.ok)} ${agent.name}: already set up ${inFile}`];
    case "removed":
      return [`  ${s.green(s.sym.ok)} ${agent.name}: removed ${r.path ? `from ${where}` : where}`];
    case "absent":
      return [`  ${s.dim(`${" ".repeat(s.sym.ok.length)} ${agent.name}: not set up ${inFile}`)}`];
    case "steps":
      return [`  ${s.sym.dot} ${agent.name}: ${r.detail}`];
    case "manual": {
      const [first, ...rest] = (r.detail ?? "").split("\n");
      const file = r.path ? `left ${shortPath(sys, r.path)} as it is: ` : "";
      return [`  ${s.red(s.sym.fail)} ${agent.name}: ${file}${first}`, ...rest.map((l) => `      ${l}`)];
    }
  }
}

function resultJson(sys: System, agent: Agent, r: Result) {
  return { id: agent.id, name: agent.name, outcome: r.outcome, scope: r.scope, path: r.path ?? null, detail: r.detail ?? null };
}

const noInputHint = (what: string) =>
  `${what} Pass --agent <ids> (${AGENTS.map((a) => a.id).join(", ")}) and --global or --project, or --yes.`;

/** The setup flow: `exwave mcp setup`, and what `exwave init` runs when you say yes. */
export async function mcpSetup(ctx: Context, options: SetupOptions = {}, deps: McpDeps = {}): Promise<number> {
  const sys = deps.sys ?? systemFor(ctx.cwd, ctx.env);
  const ask = deps.ask ?? promptAsk(ctx);
  const interactive = !options.yes && canAsk(ctx, options);
  const url = mcpUrl(ctx.env);
  const s = style(ctx);
  const json = Boolean(ctx.out.json);
  const list = states(sys);

  let ids = options.agents;
  if (!ids) {
    if (interactive) {
      ctx.out.out(s.bold("Connect your AI agents to Exwave"));
      ctx.out.out(s.dim(`Server: ${url}. Only the URL is written; each agent asks you to sign in.`));
      ctx.out.out("");
      for (const line of statusLines(sys, list, url, s)) ctx.out.out(line);
      ctx.out.out("");
      const picked = await ask.multiselect(
        "Which agents should use Exwave?",
        list.map((st) => ({
          value: st.agent.id,
          label: st.agent.name,
          hint: st.agent.inspect ? (st.detected ? undefined : "not found") : "steps to follow in the app",
        })),
        list.filter((st) => st.detected).map((st) => st.agent.id),
      );
      if (picked === undefined) return cancelled(ctx);
      ids = picked;
    } else if (options.yes) {
      ids = list.filter((st) => st.detected).map((st) => st.agent.id);
      if (ids.length === 0) throw new CliError(`No AI agents found on this machine. Name them with --agent (${AGENTS.map((a) => a.id).join(", ")}).`);
    } else {
      throw new UsageError(noInputHint("Which agents to connect?"));
    }
  }
  if (ids.length === 0) {
    if (json) printJson(ctx.out, { url, results: [] });
    else ctx.out.out("Nothing to connect.");
    return EXIT.ok;
  }
  const agents = ids.map((id) => agentById(id)!);

  let scope = options.scope;
  if (!scope) {
    if (interactive && agents.some((a) => a.scopes.includes("project"))) {
      const picked = await ask.select(
        "For which projects?",
        [
          { value: "global", label: "Every project on this machine" },
          { value: "project", label: "This project only", hint: sys.cwd },
        ],
        "global",
      );
      if (picked === undefined) return cancelled(ctx);
      scope = picked as Scope;
    } else if (interactive || options.yes || agents.every((a) => !a.scopes.includes("project"))) {
      scope = "global";
    } else {
      throw new UsageError(noInputHint("For every project or this one?"));
    }
  }

  const results: { agent: Agent; result: Result }[] = [];
  for (const agent of agents) {
    const where = agent.scopes.includes(scope) ? scope : "global";
    results.push({ agent, result: await agent.add(sys, where, url) });
  }

  if (json) {
    printJson(ctx.out, { url, scope, results: results.map(({ agent, result }) => resultJson(sys, agent, result)) });
  } else {
    if (!interactive) ctx.out.out(s.bold("Connecting your AI agents to Exwave"));
    ctx.out.out("");
    for (const { agent, result } of results) for (const l of resultLine(sys, agent, result, scope, s)) ctx.out.out(l);
    const signIn = results.filter(({ result }) => ["added", "updated", "unchanged"].includes(result.outcome));
    const hints = [...new Set(signIn.map(({ agent, result }) => agent.signIn(result.scope)).filter(Boolean))];
    if (hints.length > 0) {
      ctx.out.out("");
      ctx.out.out(s.bold("Sign in:"));
      for (const h of hints) ctx.out.out(`  ${h}`);
    }
  }
  if (interactive && results.some(({ result }) => result.outcome === "steps")) ctx.openUrl(CLAUDE_CONNECTORS_URL);
  return results.some(({ result }) => result.outcome === "manual") ? EXIT.error : EXIT.ok;
}

export async function mcpRemove(ctx: Context, options: SetupOptions = {}, deps: McpDeps = {}): Promise<number> {
  const sys = deps.sys ?? systemFor(ctx.cwd, ctx.env);
  const ask = deps.ask ?? promptAsk(ctx);
  const interactive = !options.yes && canAsk(ctx, options);
  const s = style(ctx);
  const json = Boolean(ctx.out.json);
  const list = states(sys);
  const connected = list.filter((st) => st.places.some((p) => p.configured));

  let ids = options.agents;
  if (!ids) {
    if (connected.length === 0) {
      if (json) printJson(ctx.out, { results: [] });
      else ctx.out.out("No agent has Exwave set up (Claude Desktop and claude.ai: remove it in the app).");
      return EXIT.ok;
    }
    if (interactive) {
      const picked = await ask.multiselect(
        "Take Exwave out of which agents?",
        connected.map((st) => ({ value: st.agent.id, label: st.agent.name })),
        connected.map((st) => st.agent.id),
      );
      if (picked === undefined) return cancelled(ctx);
      ids = picked;
    } else if (options.yes) {
      ids = connected.map((st) => st.agent.id);
    } else {
      throw new UsageError("Which agents? Pass --agent <ids>, or --yes for every agent that has Exwave.");
    }
  }

  const results: { agent: Agent; result: Result }[] = [];
  for (const id of ids) {
    const st = list.find((x) => x.agent.id === id)!;
    const scopes = options.scope
      ? [options.scope].filter((sc) => st.agent.scopes.includes(sc))
      : st.agent.inspect
        ? st.places.filter((p) => p.configured || p.problem).map((p) => p.scope)
        : ["global" as Scope];
    if (scopes.length === 0) scopes.push(options.scope ?? "global");
    for (const sc of scopes) results.push({ agent: st.agent, result: await st.agent.remove(sys, sc) });
  }

  if (json) {
    printJson(ctx.out, { results: results.map(({ agent, result }) => resultJson(sys, agent, result)) });
  } else {
    for (const { agent, result } of results) for (const l of resultLine(sys, agent, result, result.scope, s)) ctx.out.out(l);
  }
  return results.some(({ result }) => result.outcome === "manual") ? EXIT.error : EXIT.ok;
}

/**
 * For the end of `exwave init`: asks "Connect your AI agents to Exwave?" (default no) and runs
 * the setup flow on yes. Does nothing when no one is there to answer.
 */
export async function offerMcpSetup(ctx: Context, deps: McpDeps = {}, flags: { noInput?: boolean } = {}): Promise<number> {
  if (!canAsk(ctx, flags)) return EXIT.ok;
  const ask = deps.ask ?? promptAsk(ctx);
  const yes = await ask.confirm("Connect your AI agents to Exwave?", false);
  if (!yes) return EXIT.ok;
  return mcpSetup(ctx, { noInput: flags.noInput }, deps);
}

function cancelled(ctx: Context): number {
  ctx.out.err("Cancelled: nothing was changed.");
  return EXIT.ok;
}
