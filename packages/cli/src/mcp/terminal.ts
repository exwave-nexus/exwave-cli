import * as clack from "@clack/prompts";
import type { Context } from "../context.js";

/**
 * A small local terminal layer for `exwave mcp`: symbols with an ASCII fallback, colour, and
 * prompts that never appear without a person at the terminal. The CLI's shared terminal layer
 * replaces it when it lands; the interfaces are kept small so the swap is easy.
 */

export interface Symbols {
  ok: string;
  fail: string;
  warn: string;
  arrow: string;
  dot: string;
}

const UNICODE: Symbols = { ok: "✓", fail: "✗", warn: "▲", arrow: "→", dot: "●" };
const ASCII: Symbols = { ok: "+", fail: "x", warn: "!", arrow: "->", dot: "*" };

/**
 * Unicode only where it renders. Windows: Windows Terminal, VS Code or ConEmu. Elsewhere: a
 * UTF-8 locale and not the bare Linux console. EXWAVE_ASCII=1 forces ASCII, =0 Unicode.
 */
export function unicodeOk(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  if (env.EXWAVE_ASCII === "1") return false;
  if (env.EXWAVE_ASCII === "0") return true;
  if (platform === "win32") return Boolean(env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuTask);
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  return /utf-?8/i.test(locale) && env.TERM !== "linux";
}

export interface Style {
  sym: Symbols;
  green(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
}

export function style(ctx: Pick<Context, "env" | "out">, platform: NodeJS.Platform = process.platform): Style {
  const color = ctx.out.color && !ctx.out.json && !ctx.env.NO_COLOR && ctx.env.TERM !== "dumb";
  const wrap = (code: string) => (s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  return {
    sym: unicodeOk(ctx.env, platform) ? UNICODE : ASCII,
    green: wrap("32"),
    red: wrap("31"),
    yellow: wrap("33"),
    dim: wrap("2"),
    bold: wrap("1"),
  };
}

export interface Choice {
  value: string;
  label: string;
  hint?: string;
}

/** The questions `exwave mcp` asks. Each returns undefined when the person cancels (Ctrl+C, Esc). */
export interface Ask {
  multiselect(message: string, choices: Choice[], initial: string[]): Promise<string[] | undefined>;
  select(message: string, choices: Choice[], initial?: string): Promise<string | undefined>;
  confirm(message: string, initial: boolean): Promise<boolean | undefined>;
}

/**
 * Whether a prompt may appear: a person at the terminal (the context's prompt is set only for
 * a TTY outside CI), and neither --json nor --no-input.
 */
export function canAsk(ctx: Pick<Context, "prompt" | "env" | "out">, flags: { noInput?: boolean } = {}): boolean {
  return Boolean(ctx.prompt) && !ctx.out.json && !flags.noInput && !ctx.env.CI;
}

function settle<T>(v: T | symbol): T | undefined {
  return clack.isCancel(v) ? undefined : (v as T);
}

export const clackAsk: Ask = {
  async multiselect(message, choices, initial) {
    return settle<string[]>(
      await clack.multiselect<string>({ message, options: choices, initialValues: initial, required: false }),
    );
  },
  async select(message, choices, initial) {
    return settle<string>(await clack.select<string>({ message, options: choices, initialValue: initial }));
  },
  async confirm(message, initial) {
    return settle<boolean>(await clack.confirm({ message, initialValue: initial }));
  },
};
