import type { LogAttributes, Logger, LogLevel } from "./types.js";

export type LogSink = (line: string, level: LogLevel) => void;

const defaultSink: LogSink = (line, level) => {
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
};

function clean(attributes: LogAttributes): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Writes one JSON line per entry, the shape the runtime's event worker forwards to Exwave Logs:
 * `{"_exwave":1,"level","message","attributes","time"}`.
 */
export function createLogger(base: LogAttributes = {}, sink: LogSink = defaultSink, now: () => number = Date.now): Logger {
  const write = (level: LogLevel, message: string, attributes?: LogAttributes) => {
    const merged = clean({ ...base, ...attributes });
    const entry: Record<string, unknown> = { _exwave: 1, level, message: String(message), time: now() };
    if (Object.keys(merged).length > 0) entry.attributes = merged;
    sink(JSON.stringify(entry), level);
  };
  return {
    debug: (m, a) => write("debug", m, a),
    info: (m, a) => write("info", m, a),
    warn: (m, a) => write("warn", m, a),
    error: (m, a) => write("error", m, a),
    with: (attributes) => createLogger({ ...base, ...attributes }, sink, now),
  };
}
