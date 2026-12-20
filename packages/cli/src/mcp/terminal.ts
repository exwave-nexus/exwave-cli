import type { Context } from "../context.js";
import { CliError } from "../errors.js";
import { ui } from "../ui/print.js";
import type { Symbols as SharedSymbols, Style as SharedStyle } from "../ui/terminal.js";

/**
 * exwave mcp on the CLI's shared terminal layer (src/ui): the same symbols, colours and
 * prompts as every other command.
 */

export interface Symbols {
  ok: string;
  fail: string;
  warn: string;
  arrow: string;
  dot: string;
}

export interface Style extends Pick<SharedStyle, "green" | "red" | "yellow" | "dim" | "bold"> {
  sym: Symbols;
}

export function style(ctx: Pick<Context, "out">): Style {
  const { s, c }: { s: SharedSymbols; c: SharedStyle } = ui(ctx.out);
  return { sym: { ok: s.ok, fail: s.fail, warn: s.warn, arrow: s.arrow, dot: s.info }, green: c.green, red: c.red, yellow: c.yellow, dim: c.dim, bold: c.bold };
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
 * a TTY outside CI, without --json or --no-input), and not --no-input given to exwave mcp.
 */
export function canAsk(ctx: Pick<Context, "prompt" | "env" | "out">, flags: { noInput?: boolean } = {}): boolean {
  return Boolean(ctx.prompt) && !ctx.out.json && !flags.noInput && !ctx.env.CI;
}

async function cancellable<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof CliError && e.message === "Cancelled.") return undefined;
    throw e;
  }
}

/** The context's prompts, in the shape exwave mcp asks with. */
export function promptAsk(ctx: Pick<Context, "prompt">): Ask {
  const prompt = () => {
    if (!ctx.prompt) throw new CliError("No terminal to ask in.");
    return ctx.prompt;
  };
  const items = (choices: Choice[]) => choices.map((c) => ({ label: c.label, hint: c.hint }));
  return {
    multiselect: (message, choices, initial) =>
      cancellable(async () => {
        const picked = await prompt().multiselect(message, items(choices), choices.flatMap((c, i) => (initial.includes(c.value) ? [i] : [])));
        return picked.map((i) => choices[i]!.value);
      }),
    select: (message, choices, initial) =>
      cancellable(async () => {
        const at = initial === undefined ? -1 : choices.findIndex((c) => c.value === initial);
        const i = await prompt().select(message, items(choices), { initial: at >= 0 ? at : undefined });
        return choices[i]!.value;
      }),
    confirm: (message, initial) => cancellable(() => prompt().confirm(message, initial)),
  };
}
