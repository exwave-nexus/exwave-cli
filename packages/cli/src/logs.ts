import { authHeaders, errorFromResponse, type Fetch } from "./http.js";

/** One line from Exwave Logs (`GET /v1/query`, `GET /v1/tail`). */
export interface LogLine {
  time: string;
  labels: Record<string, string>;
  metadata?: Record<string, string>;
  message: string;
}

export interface LogFilter {
  function: string;
  level?: string[];
  contains?: string;
  requestId?: string;
}

function filterParams(f: LogFilter): URLSearchParams {
  const p = new URLSearchParams({ source: "function", function: f.function });
  for (const level of f.level ?? []) p.append("level", level);
  if (f.contains) p.set("contains", f.contains);
  if (f.requestId) p.set("metadata.request_id", f.requestId);
  return p;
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

export class LogsApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly platform: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /** Newest first, following cursors until `limit` lines. */
  async query(filter: LogFilter, opts: { start?: number; limit?: number } = {}): Promise<LogLine[]> {
    const lines: LogLine[] = [];
    const limit = opts.limit ?? 100;
    let cursor: string | null = null;
    do {
      const p = filterParams(filter);
      if (opts.start !== undefined) p.set("start", String(opts.start));
      p.set("limit", String(Math.min(1000, limit - lines.length)));
      if (cursor) p.set("cursor", cursor);
      const res = await this.fetchImpl(`${this.baseUrl}/v1/query?${p}`, { headers: authHeaders(this.apiKey, this.platform) });
      if (!res.ok) throw await errorFromResponse(res, "Reading logs");
      const body = (await res.json()) as { lines: LogLine[]; next_cursor: string | null };
      lines.push(...body.lines);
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
    const res = await this.fetchImpl(`${this.baseUrl}/v1/tail?${filterParams(filter)}`, {
      headers: { ...authHeaders(this.apiKey, this.platform), accept: "text/event-stream" },
      signal,
    });
    if (!res.ok) throw await errorFromResponse(res, "Following logs");
    if (!res.body) return;
    for await (const event of parseSse(res.body)) {
      if (event.event === "lines") {
        handlers.onLines((JSON.parse(event.data) as { lines: LogLine[] }).lines);
      } else if (event.event === "dropped") {
        handlers.onDropped?.((JSON.parse(event.data) as { dropped: number }).dropped);
      }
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
