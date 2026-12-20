import type { Output } from "../output.js";
import { ASCII, type Style, style, type Symbols, UNICODE } from "./terminal.js";

export interface Spinner {
  /** Changes the text while it runs. */
  update(text: string): void;
  ok(text: string): void;
  fail(text: string): void;
  /** Stops without a line (the caller prints its own). */
  stop(): void;
}

export interface Ui {
  s: Symbols;
  c: Style;
  /** Progress lines go to stderr, and none of them print with --json. */
  ok(text: string): void;
  warn(text: string): void;
  fail(text: string): void;
  info(text: string): void;
  /** A plain line of progress, indented like the others. */
  line(text?: string): void;
  spinner(text: string): Spinner;
}

/** Symbols, colour and progress lines for an Output, following its Unicode and colour rules. */
export function ui(out: Output): Ui {
  const s = out.unicode ? UNICODE : ASCII;
  const c = style(out.color);
  const quiet = Boolean(out.json);
  const say = (text: string) => {
    if (!quiet) out.err(text);
  };
  const ok = (text: string) => say(`${c.green(s.ok)} ${text}`);
  const fail = (text: string) => say(`${c.red(s.fail)} ${text}`);
  return {
    s,
    c,
    ok,
    fail,
    warn: (text) => say(`${c.yellow(s.warn)} ${text}`),
    info: (text) => say(`${c.cyan(s.info)} ${text}`),
    line: (text = "") => say(text ? `  ${text}` : ""),
    spinner(text) {
      // Without a terminal, only the final line prints.
      if (quiet || !out.tty || !process.stderr.isTTY) {
        return { update() {}, ok, fail, stop() {} };
      }
      let current = text;
      let frame = 0;
      const draw = () => process.stderr.write(`\r\u001b[2K${c.cyan(s.spinner[frame++ % s.spinner.length]!)} ${current}`);
      draw();
      const timer = setInterval(draw, 100);
      const end = (line?: string) => {
        clearInterval(timer);
        process.stderr.write("\r\u001b[2K");
        if (line) process.stderr.write(`${line}\n`);
      };
      return {
        update: (t) => {
          current = t;
        },
        ok: (t) => end(`${c.green(s.ok)} ${t}`),
        fail: (t) => end(`${c.red(s.fail)} ${t}`),
        stop: () => end(),
      };
    },
  };
}
