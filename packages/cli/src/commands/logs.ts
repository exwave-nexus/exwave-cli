import { type Config, requireRemote } from "../config.js";
import { CliError } from "../errors.js";
import { formatLine, LogsApi, parseSince } from "../logs.js";
import type { Output } from "../output.js";
import { assertFunctionName } from "../validate.js";

export interface LogsOptions {
  follow?: boolean;
  since?: string;
  limit?: number;
  level?: string[];
  contains?: string;
  requestId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** `exwave functions logs <name> [--follow]`: reads Exwave Logs for one function. Needs `logs: read`. */
export async function logs(config: Config, name: string, out: Output, opts: LogsOptions = {}): Promise<void> {
  assertFunctionName(name);
  const { platform, apiKey } = requireRemote(config, "logs");
  const client = new LogsApi(config.apiUrl, apiKey, platform, opts.fetchImpl);
  const filter = { function: name, level: opts.level, contains: opts.contains, requestId: opts.requestId };
  if (opts.follow) {
    out.err(`Following ${name}'s logs (Ctrl-C to stop; the stream closes after 10 minutes)…`);
    await client.tail(
      filter,
      {
        onLines: (lines) => lines.forEach((l) => out.out(out.json ? JSON.stringify(l) : formatLine(l, out.color))),
        onDropped: (n) => out.err(`… ${n} lines skipped under load`),
      },
      opts.signal,
    );
    return;
  }
  let start: number | undefined;
  try {
    start = opts.since ? parseSince(opts.since) : undefined;
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  const lines = await client.query(filter, { start, limit: opts.limit ?? 100 });
  if (out.json) return out.out(JSON.stringify({ data: lines }, null, 2));
  if (lines.length === 0) return out.err(`No logs for ${name} in this time range.`);
  // The API returns newest first; print oldest first like a terminal log.
  for (const l of lines.reverse()) out.out(formatLine(l, out.color));
}
