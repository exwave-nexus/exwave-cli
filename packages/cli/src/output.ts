export interface Output {
  out(line: string): void;
  err(line: string): void;
  /** Bytes to stdout as is (files such as invoice PDFs). */
  raw?(bytes: Uint8Array): void;
  color: boolean;
  /** --json: commands print the API's JSON (or their own JSON summary) instead of text. */
  json?: boolean;
}

/** Prints a value as JSON (for --json). */
export function printJson(out: Output, value: unknown): void {
  out.out(JSON.stringify(value, null, 2));
}

export const consoleOutput: Output = {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  raw: (b) => process.stdout.write(b),
  color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
};

export function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((row) => row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  "));
}
