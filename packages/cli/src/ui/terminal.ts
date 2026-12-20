/**
 * How the CLI draws in a terminal. A terminal does not tell a program which font it
 * uses, so the CLI never prints Nerd Font or emoji glyphs: only a few common Unicode
 * symbols, each with an ASCII stand-in for terminals where Unicode is not safe.
 */

export interface Symbols {
  ok: string;
  fail: string;
  warn: string;
  info: string;
  /** A question waiting for an answer. */
  ask: string;
  /** A question answered. */
  answered: string;
  /** The line down the left of a prompt or a step list. */
  bar: string;
  barEnd: string;
  pointer: string;
  radioOn: string;
  radioOff: string;
  boxOn: string;
  boxOff: string;
  arrow: string;
  dot: string;
  spinner: string[];
}

export const UNICODE: Symbols = {
  ok: "✓",
  fail: "✗",
  warn: "▲",
  info: "●",
  ask: "◆",
  answered: "◇",
  bar: "│",
  barEnd: "└",
  pointer: "›",
  radioOn: "●",
  radioOff: "○",
  boxOn: "◼",
  boxOff: "◻",
  arrow: "→",
  dot: "·",
  spinner: ["◒", "◐", "◓", "◑"],
};

export const ASCII: Symbols = {
  ok: "+",
  fail: "x",
  warn: "!",
  info: "*",
  ask: ">",
  answered: "-",
  bar: "|",
  barEnd: "`",
  pointer: ">",
  radioOn: "(*)",
  radioOff: "( )",
  boxOn: "[x]",
  boxOff: "[ ]",
  arrow: "->",
  dot: "-",
  spinner: ["|", "/", "-", "\\"],
};

/**
 * Whether Unicode symbols are safe. EXWAVE_ASCII=1 forces ASCII and EXWAVE_ASCII=0 forces
 * Unicode. On Windows only terminals known to draw Unicode get it (Windows Terminal, VS Code,
 * ConEmu, JetBrains, Alacritty): the old console host gets ASCII. Elsewhere Unicode, except on
 * the bare Linux console (TERM=linux) and in a locale that names another character set.
 */
export function unicodeSupported(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  if (env.EXWAVE_ASCII === "1") return false;
  if (env.EXWAVE_ASCII === "0") return true;
  if (platform === "win32") {
    return Boolean(
      env.WT_SESSION ||
        env.TERM_PROGRAM === "vscode" ||
        env.ConEmuTask ||
        env.TERMINAL_EMULATOR === "JetBrains-JediTerm" ||
        env.TERM === "xterm-256color" ||
        env.TERM === "alacritty",
    );
  }
  if (env.TERM === "linux") return false;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  // "C" and "POSIX" are what containers default to, and their terminals draw UTF-8 anyway.
  const charset = locale.split(".")[1]?.split("@")[0];
  return !charset || /^utf-?8$/i.test(charset);
}

/** Colour: on a terminal only, off for NO_COLOR and TERM=dumb, on again for FORCE_COLOR. */
export function colorEnabled(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
  if (env.NO_COLOR || env.TERM === "dumb") return false;
  return isTTY;
}

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  green(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
  /** A command or value to type: cyan, or as is without colour. */
  code(s: string): string;
}

const sgr = (open: number, close: number) => (s: string) => `\u001b[${open}m${s}\u001b[${close}m`;

export function style(color: boolean): Style {
  if (!color) {
    const id = (s: string) => s;
    return { bold: id, dim: id, green: id, red: id, yellow: id, cyan: id, code: id };
  }
  const cyan = sgr(36, 39);
  return { bold: sgr(1, 22), dim: sgr(2, 22), green: sgr(32, 39), red: sgr(31, 39), yellow: sgr(33, 39), cyan, code: cyan };
}

/** Strips colour codes, to measure or compare text. */
export function plain(s: string): string {
  // biome-ignore lint: the escape character is the point
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}
