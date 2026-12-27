import { ConfirmPrompt, isCancel, MultiSelectPrompt, SelectPrompt, TextPrompt } from "@clack/core";
import type { Choice, Prompt, TextOptions } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import { type Style, style, type Symbols } from "./terminal.js";

/**
 * Prompts drawn with @clack/core (key handling) and our own symbols, so they follow the
 * same Unicode/ASCII and colour rules as the rest of the output. They draw on stderr, so
 * stdout stays clean for whatever a command prints.
 */
export function clackPrompt(s: Symbols, color: boolean): Prompt {
  const c = style(color);
  const io = { input: process.stdin, output: process.stderr };
  const label = (item: string | Choice) => (typeof item === "string" ? { label: item } : item);

  const header = (state: string, question: string) => {
    if (state === "cancel") return `${c.red(s.fail)}  ${question}`;
    if (state === "submit") return `${c.green(s.answered)}  ${question}`;
    if (state === "error") return `${c.yellow(s.warn)}  ${question}`;
    return `${c.cyan(s.ask)}  ${question}`;
  };
  function done<T>(value: T | symbol | undefined): T {
    if (isCancel(value) || value === undefined || typeof value === "symbol") throw new CliError("Cancelled.", EXIT.error);
    return value;
  }

  return {
    async select(question, items, opts = {}) {
      const options = items.map((item, i) => ({ value: i, ...label(item) }));
      const p = new SelectPrompt({
        ...io,
        options,
        initialValue: opts.initial ?? 0,
        render() {
          const head = header(this.state, question);
          if (this.state === "submit") return `${head} ${c.dim(options[this.cursor]!.label)}\n`;
          if (this.state === "cancel") return `${head}\n`;
          const lines = options.map((o, i) =>
            i === this.cursor
              ? `${c.cyan(s.bar)}  ${c.green(s.radioOn)} ${o.label}${o.hint ? ` ${c.dim(o.hint)}` : ""}`
              : `${c.cyan(s.bar)}  ${c.dim(s.radioOff)} ${c.dim(o.label)}`,
          );
          return [head, ...lines, c.cyan(s.barEnd), ""].join("\n");
        },
      });
      return done<number>(await p.prompt());
    },

    async confirm(question, initial = false) {
      const p = new ConfirmPrompt({
        ...io,
        active: "Yes",
        inactive: "No",
        initialValue: initial,
        render() {
          const head = header(this.state, question);
          if (this.state === "submit") return `${head} ${c.dim(this.value ? "Yes" : "No")}\n`;
          if (this.state === "cancel") return `${head}\n`;
          const yes = this.value ? `${c.green(s.radioOn)} Yes` : `${c.dim(s.radioOff)} ${c.dim("Yes")}`;
          const no = !this.value ? `${c.green(s.radioOn)} No` : `${c.dim(s.radioOff)} ${c.dim("No")}`;
          return [head, `${c.cyan(s.bar)}  ${yes} / ${no}`, c.cyan(s.barEnd), ""].join("\n");
        },
      });
      return done<boolean>(await p.prompt());
    },

    async text(question, opts: TextOptions = {}) {
      const p = new TextPrompt({
        ...io,
        placeholder: opts.suggestion ?? opts.placeholder,
        defaultValue: opts.suggestion ?? opts.initial,
        initialUserInput: opts.initial,
        validate: opts.validate ? (v) => opts.validate!(v || (opts.suggestion ?? "")) : undefined,
        render() {
          const head = header(this.state, question);
          if (this.state === "submit") return `${head} ${c.dim(this.value ?? "")}\n`;
          if (this.state === "cancel") return `${head}\n`;
          const shown = this.userInput ? this.userInputWithCursor : c.dim(opts.suggestion ?? opts.placeholder ?? "");
          const lines = [head, `${c.cyan(s.bar)}  ${shown}`];
          if (this.state === "error") lines.push(`${c.yellow(s.barEnd)}  ${c.yellow(String(this.error))}`);
          else lines.push(c.cyan(s.barEnd));
          return `${lines.join("\n")}\n`;
        },
      });
      return done<string>(await p.prompt());
    },

    async multiselect(question, items, initiallySelected = []) {
      const options = items.map((item, i) => ({ value: i, ...label(item) }));
      const p = new MultiSelectPrompt({
        ...io,
        options,
        initialValues: initiallySelected,
        required: false,
        render() {
          const head = header(this.state, question);
          const chosen = (this.value ?? []) as number[];
          if (this.state === "submit") {
            const names = chosen.map((i) => options[i]!.label).join(", ");
            return `${head} ${c.dim(names || "none")}\n`;
          }
          if (this.state === "cancel") return `${head}\n`;
          const lines = options.map((o, i) => {
            const on = chosen.includes(i);
            const box = on ? c.green(s.boxOn) : c.dim(s.boxOff);
            const text = i === this.cursor ? o.label : c.dim(o.label);
            return `${c.cyan(s.bar)}  ${box} ${text}${o.hint ? ` ${c.dim(o.hint)}` : ""}`;
          });
          return [head, ...lines, `${c.cyan(s.barEnd)}  ${c.dim("space to pick, enter to confirm")}`, ""].join("\n");
        },
      });
      return done<number[]>(await p.prompt());
    },
  };
}

export type { Style };
