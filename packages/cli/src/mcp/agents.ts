import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  type EditResult,
  readJsonEntry,
  readTomlEntry,
  removeJsonEntry,
  removeTomlEntry,
  setJsonEntry,
  setTomlEntry,
} from "./edit.js";

/**
 * The AI agents `exwave mcp` knows, where each keeps its MCP servers, and how to add Exwave
 * there. File formats were checked against each agent's docs on 2026-12-20:
 *
 * - Claude Code: https://code.claude.com/docs/en/mcp (`claude mcp add --transport http`,
 *   `--scope user|project`; project scope is .mcp.json)
 * - Cursor: https://cursor.com/docs/mcp (~/.cursor/mcp.json, .cursor/mcp.json, `mcpServers`, `url`)
 * - VS Code: https://code.visualstudio.com/docs/copilot/reference/mcp-configuration (`servers`,
 *   `type: "http"`; user mcp.json in the profile folder, .vscode/mcp.json)
 * - Windsurf: https://docs.windsurf.com/windsurf/cascade/mcp (~/.codeium/windsurf/mcp_config.json,
 *   `mcpServers`, `serverUrl`; no per-project file)
 * - Codex: https://developers.openai.com/codex/mcp (`codex mcp add <name> --url`,
 *   `[mcp_servers.<name>] url` in ~/.codex/config.toml or a trusted project's .codex/config.toml)
 * - Claude Desktop and claude.ai: https://support.claude.com/en/articles/11175166 (custom
 *   connectors are added in the app's settings, not in a file)
 */

export const SERVER_NAME = "exwave";
export const DEFAULT_MCP_URL = "https://mcp.exwave.net/mcp";

export type Scope = "global" | "project";

/** What the command needs from the machine. Tests replace it. */
export interface System {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The full path of a program on PATH, or undefined. */
  which(command: string): string | undefined;
  /** Runs a program (no shell) and returns its exit code and output. */
  exec(file: string, args: string[], cwd: string): Promise<{ code: number; output: string }>;
}

export function systemFor(cwd: string, env: NodeJS.ProcessEnv): System {
  const platform = process.platform;
  return {
    home: env.HOME || env.USERPROFILE || homedir(),
    cwd,
    platform,
    env,
    which: (command) => which(command, env, platform),
    exec: (file, args, dir) => exec(file, args, dir, platform),
  };
}

function which(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const exts = platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase()) : [""];
  for (const dir of (env.PATH || env.Path || "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = join(dir, command + ext);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

function exec(file: string, args: string[], cwd: string, platform: NodeJS.Platform): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    // npm installs claude and codex as .cmd shims on Windows, which only start through a shell.
    // The arguments are our own (a name, a scope, the URL), with nothing to quote.
    const shell = platform === "win32" && /\.(cmd|bat)$/i.test(file);
    let output = "";
    try {
      const child = spawn(file, args, { cwd, shell, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (d) => (output += String(d)));
      child.stderr.on("data", (d) => (output += String(d)));
      child.on("error", (e) => resolve({ code: 127, output: output + e.message }));
      child.on("close", (code) => resolve({ code: code ?? 1, output }));
    } catch (e) {
      resolve({ code: 127, output: (e as Error).message });
    }
  });
}

/** Where Exwave stands in one place (a scope) of one agent. */
export interface Place {
  scope: Scope;
  /** The file that holds it, when there is one. */
  path?: string;
  configured: boolean;
  url?: string;
  /** Set when the file can't be read as JSON or TOML: it is left alone. */
  problem?: string;
}

export type Outcome = "added" | "updated" | "unchanged" | "removed" | "absent" | "manual" | "steps";

export interface Result {
  outcome: Outcome;
  scope: Scope;
  path?: string;
  /** For "manual": why the file was left alone and what to add by hand. For "steps": what to do. */
  detail?: string;
}

export interface Agent {
  id: string;
  name: string;
  scopes: Scope[];
  /** Whether the agent seems installed. */
  detect(sys: System): boolean;
  /** Undefined for agents whose settings live in an app (nothing to read). */
  inspect?(sys: System, scope: Scope): Place;
  add(sys: System, scope: Scope, url: string): Promise<Result>;
  remove(sys: System, scope: Scope): Promise<Result>;
  /** How to finish signing in, after setup. */
  signIn(scope: Scope): string;
}

// ---- Files ------------------------------------------------------------------------------

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const dirExists = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** ~/… for paths in the home folder, ./… for the project, else as is. */
export function shortPath(sys: Pick<System, "home" | "cwd">, path: string): string {
  const under = (dir: string) => path.startsWith(`${dir}/`) || path.startsWith(`${dir}\\`);
  // The closer folder wins: a project inside the home folder shows .cursor/…, the home ~/.cursor/….
  if (under(sys.cwd) && !(under(sys.home) && sys.home.length >= sys.cwd.length)) return path.slice(sys.cwd.length + 1);
  if (under(sys.home)) return `~${path.slice(sys.home.length)}`;
  return path;
}

interface FileFormat {
  read(text: string | undefined): ReturnType<typeof readJsonEntry>;
  set(text: string | undefined, url: string): EditResult;
  remove(text: string | undefined): EditResult;
  /** What to add by hand when the file can't be edited. */
  manual(url: string): string;
  urlOf(entry: Record<string, unknown>): string | undefined;
}

function jsonFormat(rootKey: string, entry: (url: string) => Record<string, unknown>, urlKey: string): FileFormat {
  return {
    read: (text) => readJsonEntry(text, rootKey, SERVER_NAME),
    set: (text, url) => setJsonEntry(text, rootKey, SERVER_NAME, entry(url)),
    remove: (text) => removeJsonEntry(text, rootKey, SERVER_NAME),
    manual: (url) => `"${rootKey}": { "${SERVER_NAME}": ${JSON.stringify(entry(url))} }`,
    urlOf: (e) => (typeof e[urlKey] === "string" ? (e[urlKey] as string) : undefined),
  };
}

const tomlFormat: FileFormat = {
  read: (text) => readTomlEntry(text, SERVER_NAME),
  set: (text, url) => setTomlEntry(text, SERVER_NAME, url),
  remove: (text) => removeTomlEntry(text, SERVER_NAME),
  manual: (url) => `[mcp_servers.${SERVER_NAME}]\nurl = ${JSON.stringify(url)}`,
  urlOf: (e) => (typeof e.url === "string" ? e.url : undefined),
};

export function inspectFile(path: string, format: FileFormat, scope: Scope): Place {
  const read = format.read(readText(path));
  if (!read.ok) return { scope, path, configured: false, problem: read.reason };
  return { scope, path, configured: read.entry !== undefined, url: read.entry ? format.urlOf(read.entry) : undefined };
}

export function addToFile(path: string, format: FileFormat, scope: Scope, url: string): Result {
  const before = readText(path);
  const had = format.read(before);
  const edit = format.set(before, url);
  if (!edit.ok) return { outcome: "manual", scope, path, detail: `${edit.reason}. Add this by hand:\n${format.manual(url)}` };
  if (!edit.changed) return { outcome: "unchanged", scope, path };
  writeText(path, edit.text);
  return { outcome: had.ok && had.entry ? "updated" : "added", scope, path };
}

export function removeFromFile(path: string, format: FileFormat, scope: Scope): Result {
  const before = readText(path);
  const edit = format.remove(before);
  if (!edit.ok) return { outcome: "manual", scope, path, detail: `${edit.reason}. Remove "${SERVER_NAME}" from it by hand.` };
  if (!edit.changed) return { outcome: "absent", scope, path };
  writeText(path, edit.text);
  return { outcome: "removed", scope, path };
}

function fileAgent(spec: {
  id: string;
  name: string;
  scopes: Scope[];
  detect(sys: System): boolean;
  path(sys: System, scope: Scope): string;
  format: FileFormat;
  signIn: string;
}): Agent {
  const signIn = spec.signIn;
  return {
    id: spec.id,
    name: spec.name,
    scopes: spec.scopes,
    detect: spec.detect,
    signIn: () => signIn,
    inspect: (sys, scope) => inspectFile(spec.path(sys, scope), spec.format, scope),
    add: async (sys, scope, url) => addToFile(spec.path(sys, scope), spec.format, scope, url),
    remove: async (sys, scope) => removeFromFile(spec.path(sys, scope), spec.format, scope),
  };
}

// ---- The agents -------------------------------------------------------------------------

/** VS Code's user profile folder. */
export function vscodeUserDir(sys: System): string {
  if (sys.platform === "win32") return join(sys.env.APPDATA || join(sys.home, "AppData", "Roaming"), "Code", "User");
  if (sys.platform === "darwin") return join(sys.home, "Library", "Application Support", "Code", "User");
  return join(sys.env.XDG_CONFIG_HOME || join(sys.home, ".config"), "Code", "User");
}

const codexHome = (sys: System) => sys.env.CODEX_HOME || join(sys.home, ".codex");
const claudeJson = (sys: System) =>
  sys.env.CLAUDE_CONFIG_DIR ? join(sys.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(sys.home, ".claude.json");

const mcpJsonFormat = jsonFormat("mcpServers", (url) => ({ type: "http", url }), "url");

/** Claude Code: through `claude mcp add` when it is on PATH, else .mcp.json for a project. */
const claudeCode: Agent = {
  id: "claude-code",
  name: "Claude Code",
  scopes: ["global", "project"],
  detect: (sys) => Boolean(sys.which("claude")),
  signIn: () => "In Claude Code, run /mcp and pick exwave to sign in.",
  inspect(sys, scope) {
    if (scope === "project") return inspectFile(join(sys.cwd, ".mcp.json"), mcpJsonFormat, scope);
    // User scope lives in ~/.claude.json, which Claude Code owns: read it, never write it.
    const place = inspectFile(claudeJson(sys), mcpJsonFormat, scope);
    return { ...place, path: undefined };
  },
  async add(sys, scope, url) {
    const claude = sys.which("claude");
    const cliScope = scope === "global" ? "user" : "project";
    const command = `claude mcp add --transport http --scope ${cliScope} ${SERVER_NAME} ${url}`;
    if (!claude) {
      if (scope === "project") return addToFile(join(sys.cwd, ".mcp.json"), mcpJsonFormat, scope, url);
      return { outcome: "manual", scope, detail: `The claude command is not on your PATH. Once Claude Code is installed, run:\n${command}` };
    }
    const place = this.inspect!(sys, scope);
    if (place.configured && place.url === url) return { outcome: "unchanged", scope, path: place.path };
    if (place.configured) await sys.exec(claude, ["mcp", "remove", "--scope", cliScope, SERVER_NAME], sys.cwd);
    const run = await sys.exec(claude, ["mcp", "add", "--transport", "http", "--scope", cliScope, SERVER_NAME, url], sys.cwd);
    if (run.code !== 0) return { outcome: "manual", scope, detail: `claude mcp add failed: ${lastLine(run.output)}. Run it yourself:\n${command}` };
    return { outcome: place.configured ? "updated" : "added", scope, path: scope === "project" ? join(sys.cwd, ".mcp.json") : undefined };
  },
  async remove(sys, scope) {
    const place = this.inspect!(sys, scope);
    if (!place.configured) return { outcome: "absent", scope, path: place.path };
    const claude = sys.which("claude");
    const cliScope = scope === "global" ? "user" : "project";
    if (!claude) {
      if (scope === "project") return removeFromFile(join(sys.cwd, ".mcp.json"), mcpJsonFormat, scope);
      return { outcome: "manual", scope, detail: `Run: claude mcp remove --scope ${cliScope} ${SERVER_NAME}` };
    }
    const run = await sys.exec(claude, ["mcp", "remove", "--scope", cliScope, SERVER_NAME], sys.cwd);
    if (run.code !== 0) return { outcome: "manual", scope, detail: `claude mcp remove failed: ${lastLine(run.output)}` };
    return { outcome: "removed", scope, path: place.path };
  },
};

const cursor = fileAgent({
  id: "cursor",
  name: "Cursor",
  scopes: ["global", "project"],
  detect: (sys) => dirExists(join(sys.home, ".cursor")) || Boolean(sys.which("cursor")),
  path: (sys, scope) => (scope === "global" ? join(sys.home, ".cursor", "mcp.json") : join(sys.cwd, ".cursor", "mcp.json")),
  format: jsonFormat("mcpServers", (url) => ({ url }), "url"),
  signIn: "In Cursor, open Settings > MCP and sign in to exwave when it asks.",
});

const vscode = fileAgent({
  id: "vscode",
  name: "VS Code",
  scopes: ["global", "project"],
  detect: (sys) => Boolean(sys.which("code")) || dirExists(vscodeUserDir(sys)),
  path: (sys, scope) => (scope === "global" ? join(vscodeUserDir(sys), "mcp.json") : join(sys.cwd, ".vscode", "mcp.json")),
  format: jsonFormat("servers", (url) => ({ type: "http", url }), "url"),
  signIn: "In VS Code, run MCP: List Servers, start exwave and sign in in the browser.",
});

const windsurfFile = (sys: System) => join(sys.home, ".codeium", "windsurf", "mcp_config.json");
const windsurf = fileAgent({
  id: "windsurf",
  name: "Windsurf",
  scopes: ["global"],
  detect: (sys) => dirExists(join(sys.home, ".codeium", "windsurf")) || Boolean(sys.which("windsurf")),
  path: (sys) => windsurfFile(sys),
  format: jsonFormat("mcpServers", (url) => ({ serverUrl: url }), "serverUrl"),
  signIn: "In Windsurf, refresh the MCP servers in Cascade and sign in to exwave when it asks.",
});

/** Codex: `codex mcp add` for every project when it is on PATH, else config.toml directly. */
const codexFiles = fileAgent({
  id: "codex",
  name: "Codex",
  scopes: ["global", "project"],
  detect: () => false,
  path: (sys, scope) => (scope === "global" ? join(codexHome(sys), "config.toml") : join(sys.cwd, ".codex", "config.toml")),
  format: tomlFormat,
  signIn: "",
});
const codex: Agent = {
  ...codexFiles,
  detect: (sys) => Boolean(sys.which("codex")) || dirExists(codexHome(sys)),
  signIn: (scope) =>
    scope === "project"
      ? "For Codex, run: codex mcp login exwave (Codex reads .codex/config.toml only in a project you trust)."
      : "For Codex, run: codex mcp login exwave",
  async add(sys, scope, url) {
    const bin = sys.which("codex");
    if (scope === "project" || !bin) return codexFiles.add(sys, scope, url);
    const place = codexFiles.inspect!(sys, scope);
    if (place.problem) return codexFiles.add(sys, scope, url); // reports what to add by hand
    if (place.configured && place.url === url) return { outcome: "unchanged", scope, path: place.path };
    if (place.configured) await sys.exec(bin, ["mcp", "remove", SERVER_NAME], sys.cwd);
    const run = await sys.exec(bin, ["mcp", "add", SERVER_NAME, "--url", url], sys.cwd);
    if (run.code !== 0) return codexFiles.add(sys, scope, url);
    return { outcome: place.configured ? "updated" : "added", scope, path: place.path };
  },
};

export const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";

/** Claude Desktop and claude.ai: remote servers are added in the app, so this prints the steps. */
const claudeApp: Agent = {
  id: "claude-app",
  name: "Claude Desktop and claude.ai",
  scopes: ["global"],
  detect: () => false,
  signIn: () => "",
  add: async (_sys, scope, url) => ({
    outcome: "steps",
    scope,
    detail: `In Claude, open Settings > Connectors (${CLAUDE_CONNECTORS_URL}), click Add custom connector, name it Exwave and paste ${url}. Then click Connect to sign in.`,
  }),
  remove: async (_sys, scope) => ({
    outcome: "steps",
    scope,
    detail: `In Claude, open Settings > Connectors (${CLAUDE_CONNECTORS_URL}) and remove Exwave.`,
  }),
};

export const AGENTS: Agent[] = [claudeCode, cursor, vscode, windsurf, codex, claudeApp];

export function agentById(id: string): Agent | undefined {
  return AGENTS.find((a) => a.id === id);
}

function lastLine(output: string): string {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  return lines[lines.length - 1] ?? "no output";
}

