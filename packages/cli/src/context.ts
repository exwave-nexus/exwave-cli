import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_API_URL, DEFAULT_AUTH_ORIGIN, DEFAULT_NEXUS_AUTH_URL, DEFAULT_NEXUS_URL } from "./constants.js";
import { type CredentialStore, systemCredentialStore } from "./credentials.js";
import type { Fetch } from "./http.js";
import { consoleOutput, type Output } from "./output.js";
import { standalone } from "./standalone.js";

/** Questions the CLI can ask. Absent when stdin or stderr is not a terminal (CI). */
export interface Prompt {
  /** Returns the index of the chosen item. */
  select(question: string, items: string[]): Promise<number>;
  confirm(question: string): Promise<boolean>;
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
  /** Runs a program in this terminal (psql, mongosh) and returns its exit code. Tests replace it. */
  run?(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number>;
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

export function terminalPrompt(): Prompt {
  const ask = async (question: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    async select(question, items) {
      process.stderr.write(`${question}\n`);
      items.forEach((item, i) => process.stderr.write(`  ${i + 1}) ${item}\n`));
      for (;;) {
        const answer = Number(await ask(`Choose 1-${items.length}: `));
        if (Number.isInteger(answer) && answer >= 1 && answer <= items.length) return answer - 1;
      }
    },
    async confirm(question) {
      return /^y(es)?$/i.test(await ask(`${question} [y/N] `));
    },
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

export function systemContext(cwd: string, env: NodeJS.ProcessEnv, out: Output = consoleOutput): Context {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY) && !env.CI;
  const u = urls(env);
  return {
    cwd,
    env,
    out,
    fetch: (input, init) => fetch(input, init),
    store: systemCredentialStore(env, u.nexusUrl, out),
    prompt: interactive ? terminalPrompt() : undefined,
    openUrl: openInBrowser,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    hostname: hostname(),
    cliVersion: cliVersion(),
    ...u,
  };
}
