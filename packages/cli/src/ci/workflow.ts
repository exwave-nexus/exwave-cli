import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { BUILD_FILE_NAMES, type RepoPath, workflowsDir } from "./repository.js";

/** The reusable workflow that builds and sends the functions (github.com/exwave-nexus/deploy). */
export const DEPLOY_WORKFLOW = "exwave-nexus/deploy/.github/workflows/functions.yml@v1";

/** What a workflow file says: the developer's answers, and the game. */
export interface Workflow {
  gameName: string;
  gameId: string;
  branch: string;
  /** GitHub starts the workflow only when one of these changes. Patterns, not escaped. */
  files: RepoPath[];
  functions: RepoPath;
  /** Folders the functions take code from, next to their own. */
  shared: RepoPath[];
  directory: RepoPath;
  install: string;
  build: string;
  /** Inputs that setup never asks for, kept when a developer added them. */
  runner?: string;
  timeout?: string;
}

/** A value as YAML: plain when that is safe, else in double quotes. */
function scalar(value: string): string {
  const plain = /^[A-Za-z0-9_./][A-Za-z0-9_./ @=*+-]*$/.test(value) && !value.endsWith(" ");
  // Words and numbers that YAML would not read as text.
  const other = /^(?:true|false|yes|no|on|off|y|n|null|[-+.]*\d[\d_.eExXoOa-fA-F+-]*)$/i.test(value);
  return plain && !other ? value : JSON.stringify(value);
}

function unquote(text: string): string {
  if (!text.startsWith('"')) return text;
  try {
    return String(JSON.parse(text));
  } catch {
    return text;
  }
}

/** GitHub's patterns give *, ?, +, [, ] and ! a meaning: a backslash takes it away. */
const escapePattern = (s: string) => s.replace(/[\\*?+[\]!]/g, "\\$&");
const unescapePattern = (s: string) => s.replace(/\\(.)/g, "$1");

const folderPattern = (folder: RepoPath) => (folder === "." ? "**" : `${escapePattern(folder)}/**`);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The workflow file's text. `file` is its own path in the repository. */
export function workflowText(w: Workflow, file: RepoPath): string {
  const name = oneLine(w.gameName);
  const paths = [...new Set([folderPattern(w.functions), ...w.files.map(escapePattern), ...w.shared.map(folderPattern), escapePattern(file)])];
  const lines = [
    "# Written by: exwave functions ci setup. Run it again to change an answer.",
    `name: ${scalar(`Deploy the functions of ${name}`)}`,
    "on:",
    "  push:",
    `    branches: [${JSON.stringify(escapePattern(w.branch))}]`,
    "    paths: # GitHub starts the workflow only when these files change",
    ...paths.map((p) => `      - ${p.startsWith("*") ? JSON.stringify(p) : scalar(p)}`),
    "  workflow_dispatch: # also allows a manual start on GitHub",
    "permissions:",
    "  contents: read",
    "  id-token: write # lets GitHub sign a message that says where the deploy comes from",
    "jobs:",
    "  deploy:",
    `    uses: ${DEPLOY_WORKFLOW}`,
    "    with:",
    `      game: ${w.gameId} # ${name}`,
    `      functions: ${scalar(w.functions)}`,
    `      directory: ${scalar(w.directory)}`,
    `      install: ${scalar(w.install)}`,
    `      build: ${scalar(w.build)}`,
  ];
  if (w.runner) lines.push(`      runner: ${scalar(w.runner)}`);
  if (w.timeout) lines.push(`      timeout: ${w.timeout}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Reads the answers back from a workflow file. It knows the layout workflowText writes, not
 * all of YAML: what it does not find is left out, and `changed` then says the file differs.
 */
export function readWorkflow(text: string, file: RepoPath): { workflow: Partial<Workflow>; changed: boolean } {
  const normal = text.replace(/\r\n/g, "\n");
  const lines = normal.split("\n");
  const input = (key: string) => {
    const m = new RegExp(`^ {6}${key}: (.*)$`, "m").exec(normal);
    return m ? unquote(m[1]!.trim()) : undefined;
  };
  const game = /^ {6}game: "?([0-9a-fA-F-]{36})"?(?: # (.*))?$/m.exec(normal);
  const branch = /^ {4}branches: \[("(?:[^"\\]|\\.)*")\]$/m.exec(normal);
  const start = lines.findIndex((l) => l.startsWith("    paths:"));
  const patterns: string[] = [];
  for (let i = start + 1; start >= 0 && lines[i]?.startsWith("      - "); i++) patterns.push(unquote(lines[i]!.slice(8).trim()));

  const functions = input("functions");
  const files: string[] = [];
  const shared: string[] = [];
  let known = true;
  for (const p of patterns) {
    const isFolder = p === "**" || p.endsWith("/**");
    const path = p === "**" ? "." : unescapePattern(isFolder ? p.slice(0, -3) : p);
    if (isFolder) {
      if (path !== functions) shared.push(path);
    } else if (path !== file) {
      if (!BUILD_FILE_NAMES.includes(posix.basename(path))) known = false;
      files.push(path);
    }
  }
  const workflow: Partial<Workflow> = {
    gameId: game?.[1]?.toLowerCase(),
    gameName: game?.[2],
    branch: branch ? unescapePattern(unquote(branch[1]!)) : undefined,
    files,
    functions,
    shared,
    directory: input("directory"),
    install: input("install"),
    build: input("build"),
    runner: input("runner"),
    timeout: input("timeout"),
  };
  const { gameId, gameName, branch: b, directory, install, build } = workflow;
  const complete = [gameId, gameName, b, functions, directory, install, build].every((v) => v !== undefined);
  return { workflow, changed: !(complete && known && workflowText(workflow as Workflow, file) === normal) };
}

export interface WorkflowFile {
  /** Its path in the repository. */
  file: RepoPath;
  text: string;
  workflow: Partial<Workflow>;
  /** A person edited it since setup wrote it. */
  changed: boolean;
}

export function openWorkflow(top: string, file: RepoPath): WorkflowFile | undefined {
  const path = join(top, file);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  return { file, text, ...readWorkflow(text, file) };
}

/** The game's workflow file, whatever its name: the game's slug can change. */
export function findWorkflow(top: string, gameId: string): WorkflowFile | undefined {
  const dir = workflowsDir(top);
  if (!existsSync(dir)) return undefined;
  for (const name of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const text = readFileSync(join(dir, name), "utf8");
    if (text.includes("exwave-nexus/deploy/") && text.toLowerCase().includes(gameId.toLowerCase())) return openWorkflow(top, `.github/workflows/${name}`);
  }
  return undefined;
}
