import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_API_URL, DEFAULT_AUTH_ORIGIN, DEFAULT_NEXUS_AUTH_URL, DEFAULT_NEXUS_URL } from "./constants.js";
import { type CredentialStore, systemCredentialStore } from "./credentials.js";
import type { DockerRunner } from "./docker.js";
import type { Fetch } from "./http.js";
import { consoleOutput, type Output } from "./output.js";
import { standalone } from "./standalone.js";
import { clackPrompt } from "./ui/prompt.js";
import { ASCII, UNICODE } from "./ui/terminal.js";

/** An item of a select or multiselect, with an optional dimmed hint after it. */
export interface Choice {
  label: string;
  hint?: string;
}

export interface TextOptions {
  placeholder?: string;
  initial?: string;
  /** Shown dimmed: Enter accepts it, and typing replaces it. */
  suggestion?: string;
  /** Returns an error message, or undefined when the value is fine. */
  validate?(value: string): string | undefined;
}

/**
 * Questions the CLI can ask. Absent when it must not ask: stdin or stderr is not a
 * terminal, CI is set, or --json or --no-input was passed. Commands then fail with the
 * flag to pass instead.
 */
export interface Prompt {
  /** Returns the index of the chosen item. */
  select(question: string, items: (string | Choice)[], opts?: { initial?: number }): Promise<number>;
  confirm(question: string, initial?: boolean): Promise<boolean>;
  text(question: string, opts?: TextOptions): Promise<string>;
  /** Returns the indexes of the chosen items. */
  multiselect(question: string, items: (string | Choice)[], initiallySelected?: number[]): Promise<number[]>;
}

/** Everything a command touches outside its arguments, so tests can replace it. */
export interface Context {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: Output;
  fetch: Fetch;
  store: CredentialStore;
  prompt: Prompt | undefined;
  openUrl(url: string): void;
  sleep(ms: number): Promise<void>;
  hostname: string;
  cliVersion: string;
  /** The developer API, https://api.exwave.net. */
  apiUrl: string;
  /** Nexus's web app: the device approval page and links to it. */
  nexusUrl: string;
  nexusAuthUrl: string;
  authOrigin: string;
  /** Everything on standard input, for secrets kept out of the command line. Tests replace it. */
  readStdin?(): string;
  /** Runs a program in this terminal (psql, mongosh) and returns its exit code. Tests replace it. */
  run?(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number>;
  /** Runs Docker (see docker.ts). Tests replace it. */
  docker?: DockerRunner;
}

export function cliVersion(): string {
  const embedded = standalone();
  if (embedded) return embedded.version;
  const here = dirname(fileURLToPath(import.meta.url));
  return (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version: string }).version;
}

const trim = (u: string) => u.replace(/\/+$/, "");

export function urls(env: NodeJS.ProcessEnv): Pick<Context, "apiUrl" | "nexusUrl" | "nexusAuthUrl" | "authOrigin"> {
  return {
    apiUrl: trim(env.EXWAVE_API_URL || DEFAULT_API_URL),
    nexusUrl: trim(env.EXWAVE_NEXUS_URL || DEFAULT_NEXUS_URL),
    nexusAuthUrl: trim(env.EXWAVE_NEXUS_AUTH_URL || DEFAULT_NEXUS_AUTH_URL),
    authOrigin: trim(env.EXWAVE_AUTH_URL || DEFAULT_AUTH_ORIGIN),
  };
}

export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is printed as well.
  }
}

export function systemContext(cwd: string, env: NodeJS.ProcessEnv, out: Output = consoleOutput, opts: { noInput?: boolean } = {}): Context {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY) && !env.CI && !out.json && !opts.noInput;
  const u = urls(env);
  return {
    cwd,
    env,
    out,
    fetch: (input, init) => fetch(input, init),
    store: systemCredentialStore(env, u.nexusUrl, out),
    readStdin: () => readFileSync(0, "utf8"),
    prompt: interactive ? clackPrompt(out.unicode ? UNICODE : ASCII, out.color) : undefined,
    openUrl: openInBrowser,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    hostname: hostname(),
    cliVersion: cliVersion(),
    ...u,
  };
}
