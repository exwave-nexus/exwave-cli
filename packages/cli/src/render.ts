import { table } from "./output.js";

/** Columns shown first in a list, when the items have them. */
const PREFERRED = ["id", "key", "slug", "name", "email", "path", "status", "state", "version", "kind", "region", "plan", "created_at", "updated_at", "expires_at"];
const MAX_COLUMNS = 7;
const MAX_CELL = 48;

function cell(v: unknown): string {
  if (v === null || v === undefined) return "-";
  if (typeof v === "string") return v.length > MAX_CELL ? `${v.slice(0, MAX_CELL - 1)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = JSON.stringify(v);
  return s.length > MAX_CELL ? `${s.slice(0, MAX_CELL - 1)}…` : s;
}

const scalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** A table of objects: preferred columns first, then other scalar fields, at most 7. */
export function listTable(items: Record<string, unknown>[]): string[] {
  if (items.length === 0) return ["(none)"];
  const keys: string[] = [];
  for (const item of items) for (const k of Object.keys(item)) if (!keys.includes(k)) keys.push(k);
  const scalarKeys = keys.filter((k) => items.some((i) => i[k] !== undefined && scalar(i[k])));
  const cols = [...PREFERRED.filter((k) => scalarKeys.includes(k)), ...scalarKeys.filter((k) => !PREFERRED.includes(k))].slice(0, MAX_COLUMNS);
  if (cols.length === 0) return items.map((i) => JSON.stringify(i));
  return table([cols.map((c) => c.toUpperCase()), ...items.map((i) => cols.map((c) => cell(i[c])))]);
}

/** An object as indented `key: value` lines; nested lists of objects as tables. */
export function objectLines(value: Record<string, unknown>, indent = ""): string[] {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const inner = objectLines(v as Record<string, unknown>, `${indent}  `);
      lines.push(inner.length > 0 ? `${indent}${k}:` : `${indent}${k}: {}`, ...inner);
    } else if (Array.isArray(v)) {
      if (v.length === 0) lines.push(`${indent}${k}: []`);
      else if (v.every(scalar)) lines.push(`${indent}${k}: ${v.map((x) => String(x)).join(", ")}`);
      else if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
        lines.push(`${indent}${k}:`, ...listTable(v as Record<string, unknown>[]).map((l) => `${indent}  ${l}`));
      } else lines.push(`${indent}${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${indent}${k}: ${v === null ? "-" : String(v)}`);
    }
  }
  return lines;
}

/** How a JSON answer is printed without --json. */
export function render(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.every((x) => x && typeof x === "object" && !Array.isArray(x)) ? listTable(value as Record<string, unknown>[]) : value.map((x) => String(x));
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (Array.isArray(o.data) && Object.keys(o).every((k) => k === "data" || k === "next_cursor")) return render(o.data);
    return objectLines(o);
  }
  return [String(value)];
}
