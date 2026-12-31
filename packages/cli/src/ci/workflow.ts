import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type RepoPath, workflowsDir } from "./repository.js";

/** The reusable workflow that deploys the functions and the files (github.com/exwave-nexus/deploy). */
export const DEPLOY_WORKFLOW = "exwave-nexus/deploy/.github/workflows/deploy.yml@v2";

/** The first line of the file that `exwave functions ci setup` wrote, for functions only. */
const OLD_HEADER = "# Written by: exwave functions ci setup.";

/** What a workflow file says: the developer's answers, and the game. */
export interface Workflow {
  gameName: string;
  gameId: string;
  /** The folder with exwave.toml. */
  project: RepoPath;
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

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The workflow file's text. It names no environment: Exwave knows which one follows a branch. */
export function workflowText(w: Workflow): string {
  const name = oneLine(w.gameName);
  const lines = [
    "# Written by: exwave ci setup. Run it again to change an answer.",
    `name: ${scalar(`Deploy ${name}`)}`,
    "on:",
    "  push:",
    '    branches: ["**"] # Exwave knows which environment follows a branch. For the others, nothing happens',
    "  workflow_dispatch: # also allows a manual start on GitHub",
    "permissions:",
    "  contents: read",
    "  id-token: write # lets GitHub sign a message that says where the deploy comes from",
    "jobs:",
    "  deploy:",
    `    uses: ${DEPLOY_WORKFLOW}`,
    "    with:",
    `      game: ${w.gameId} # ${name}`,
    `      project: ${scalar(w.project)}`,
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
export function readWorkflow(text: string): { workflow: Partial<Workflow>; changed: boolean } {
  const normal = text.replace(/\r\n/g, "\n");
  const input = (key: string) => {
    const m = new RegExp(`^ {6}${key}: (.*)$`, "m").exec(normal);
    return m ? unquote(m[1]!.trim()) : undefined;
  };
  const game = /^ {6}game: "?([0-9a-fA-F-]{36})"?(?: # (.*))?$/m.exec(normal);
  const workflow: Partial<Workflow> = {
    gameId: game?.[1]?.toLowerCase(),
    gameName: game?.[2],
    project: input("project"),
    directory: input("directory"),
    install: input("install"),
    build: input("build"),
    runner: input("runner"),
    timeout: input("timeout"),
  };
  const { gameId, gameName, project, directory, install, build } = workflow;
  const complete = [gameId, gameName, project, directory, install, build].every((v) => v !== undefined);
  return { workflow, changed: !(complete && workflowText(workflow as Workflow) === normal) };
}

export interface WorkflowFile {
  /** Its path in the repository. */
  file: RepoPath;
  text: string;
  workflow: Partial<Workflow>;
  /** A person edited it since setup wrote it. */
  changed: boolean;
  /** The older setup wrote it, for functions only. */
  old: boolean;
}

export function openWorkflow(top: string, file: RepoPath): WorkflowFile | undefined {
  const path = join(top, file);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  return { file, text, old: text.startsWith(OLD_HEADER), ...readWorkflow(text) };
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
