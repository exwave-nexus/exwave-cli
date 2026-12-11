import { OPERATIONS } from "./generated/operations.js";

/** One operation of the Exwave developer API, as scripts/sync-spec.mjs records it. */
export interface Param {
  name: string;
  required?: boolean;
  type?: string;
  multiple?: boolean;
  description?: string;
  enum?: unknown[];
}

export interface BodyField {
  type: string;
  description?: string;
  enum?: unknown[];
}

export interface Operation {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  summary?: string;
  deprecated?: boolean;
  pathParams: { name: string; description?: string }[];
  query: Param[];
  headers: Param[];
  body?: {
    required: boolean;
    contentTypes: string[];
    fields?: { props: Record<string, BodyField>; required: string[] };
  };
  responseTypes: string[];
  /** Answers `{data, next_cursor}`. */
  list?: boolean;
}

const byId = new Map(OPERATIONS.map((o) => [o.id, o]));

export function operation(id: string): Operation {
  const op = byId.get(id);
  if (!op) throw new Error(`No operation ${id} in the bundled spec`);
  return op;
}

export function findOperation(id: string): Operation | undefined {
  return byId.get(id);
}

/** The operation for `METHOD /v1/...`, matching `{params}` against concrete segments. */
export function matchPath(method: string, path: string): { op: Operation; params: Record<string, string> } | undefined {
  const segs = path.split("?")[0]!.split("/").filter(Boolean);
  for (const op of OPERATIONS) {
    if (op.method !== method.toUpperCase()) continue;
    const tpl = op.path.split("/").filter(Boolean);
    if (tpl.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < tpl.length && ok; i++) {
      const t = tpl[i]!;
      if (t.startsWith("{") && t.endsWith("}")) params[t.slice(1, -1)] = decodeURIComponent(segs[i]!);
      else ok = t === segs[i];
    }
    if (ok) return { op, params };
  }
  return undefined;
}

export { OPERATIONS };
