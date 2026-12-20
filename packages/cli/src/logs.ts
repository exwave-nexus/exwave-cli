import { ApiClient } from "./client.js";
import type { Fetch } from "./http.js";

/** One line from Exwave Logs (`logs/query`, `logs/tail`). */
export interface LogLine {
  time: string;
  labels: Record<string, string>;
  metadata?: Record<string, string>;
  message: string;
}

export interface LogFilter {
  /** One function's lines (source=function). Without it, every line of the game. */
  function?: string;
  level?: string[];
  contains?: string;
  requestId?: string;
  /** Label filters (service, fleet, region, env): each repeatable. */
  labels?: Record<string, string[] | undefined>;
  /** Metadata filters (player_id, server, match_id). */
  metadata?: Record<string, string | undefined>;
}

function filterQuery(f: LogFilter): Record<string, string | string[] | undefined> {
  const q: Record<string, string | string[] | undefined> = {
    source: f.function ? "function" : undefined,
    function: f.function,
    level: f.level && f.level.length > 0 ? f.level : undefined,
    contains: f.contains,
    "metadata.request_id": f.requestId,
  };
  for (const [k, v] of Object.entries(f.labels ?? {})) if (v && v.length > 0) q[k] = v;
  for (const [k, v] of Object.entries(f.metadata ?? {})) if (v) q[`metadata.${k}`] = v;
  return q;
}

/** Parses `30s`, `15m`, `2h`, `1d` or an absolute time into Unix ms. */
export function parseSince(value: string, now = Date.now()): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(value);
  if (m) {
    const n = Number(m[1]);
    const unit = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2] as "s" | "m" | "h" | "d"];
    return now - n * unit;
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`Invalid --since "${value}". Use e.g. 15m, 2h, 1d or an RFC 3339 time.`);
  return t;
}

/** Exwave Logs' part of the developer API: `/v1/platforms/{platform}/logs/...`. */
export class LogsApi {
  private readonly client: ApiClient;
  constructor(
    baseUrl: string,
    apiKey: string,
    private readonly platform: string,
    fetchImpl: Fetch = fetch,
  ) {
    this.client = new ApiClient(baseUrl, apiKey, fetchImpl);
  }

  /** Newest first, following cursors until `limit` lines. */
  async query(filter: LogFilter, opts: { start?: number; limit?: number } = {}): Promise<LogLine[]> {
    const lines: LogLine[] = [];
    const limit = opts.limit ?? 100;
    let cursor: string | null = null;
    do {
      const body: { data: LogLine[]; next_cursor: string | null } = await this.client.json(
        "logs_query",
        {
          path: { platform: this.platform },
          query: {
            ...filterQuery(filter),
            start: opts.start !== undefined ? String(opts.start) : undefined,
            limit: String(Math.min(1000, limit - lines.length)),
            cursor: cursor ?? undefined,
          },
        },
        "Reading logs",
      );
      lines.push(...body.data);
      cursor = body.next_cursor;
    } while (cursor && lines.length < limit);
    return lines;
  }

  /** Live tail over Server-Sent Events. Calls `onLines` per `lines` event, `onDropped` per `dropped` event. */
  async tail(
    filter: LogFilter,
    handlers: { onLines: (lines: LogLine[]) => void; onDropped?: (n: number) => void },
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.client.call(
      "logs_tail",
      { path: { platform: this.platform }, query: filterQuery(filter), headers: { accept: "text/event-stream" }, signal },
      "Following logs",
    );
    if (!res.stream) return;
    await followLines(res.stream, handlers);
  }
}

/** Reads a Logs tail stream: `lines` and `dropped` events. */
export async function followLines(
  stream: ReadableStream<Uint8Array>,
  handlers: { onLines: (lines: LogLine[]) => void; onDropped?: (n: number) => void },
): Promise<void> {
  for await (const event of parseSse(stream)) {
    if (event.event === "lines") {
      const body = JSON.parse(event.data) as { lines?: LogLine[]; data?: LogLine[] };
      handlers.onLines(body.lines ?? body.data ?? []);
    } else if (event.event === "dropped") {
      handlers.onDropped?.((JSON.parse(event.data) as { dropped: number }).dropped);
    }
  }
}

export interface SseEvent {
  event: string;
  data: string;
}

/** Minimal Server-Sent Events parser (comments and heartbeats are skipped). */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.search(/\r?\n/)) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + (buffer[nl] === "\r" ? 2 : 1));
      if (line === "") {
        if (data.length > 0) yield { event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith(":")) {
        // comment / heartbeat
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const val = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = val;
        else if (field === "data") data.push(val);
      }
    }
  }
}

export function formatLine(line: LogLine, color: boolean): string {
  const level = (line.labels.level ?? "info").toUpperCase().padEnd(5);
  const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const levelColored =
    level.startsWith("ERROR") || level.startsWith("FATAL")
      ? paint(31, level)
      : level.startsWith("WARN")
        ? paint(33, level)
        : level.startsWith("DEBUG")
          ? paint(90, level)
          : paint(36, level);
  const meta = Object.entries(line.metadata ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${paint(90, line.time)} ${levelColored} ${line.message}${meta ? ` ${paint(90, meta)}` : ""}`;
}
