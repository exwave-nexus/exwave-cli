#!/usr/bin/env node
// Builds packages/cli/src/generated/operations.ts from the merged Exwave API spec.
//
//   node scripts/sync-spec.mjs                      # the spec published at exwave.net/docs/api
//   node scripts/sync-spec.mjs path/to/openapi.json [label] # a local merge (exwave-api: bun run merge)
//
// The CLI ships this catalogue, not the 1.4 MB spec: per operation its method, path,
// summary, parameters, and the top-level fields of its JSON body. A test checks that
// every operation has a command (src/commands-table.ts), so a new route fails CI until
// it gets one.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "https://www.exwave.net/docs/api/openapi.json";
const METHODS = ["get", "post", "put", "patch", "delete"];
// For operations whose spec has no summary yet.
const SUMMARIES = {
  list_exports: "List a platform's data exports",
  create_export: "Start a data export of databases and files",
  get_export: "Get a data export and its download link",
  cancel_export: "Cancel a data export",
};
const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, "..", "packages", "cli", "src", "generated", "operations.ts");

const source = process.argv[2] ?? DEFAULT_SOURCE;
const spec = /^https?:/.test(source)
  ? await fetch(source).then((r) => {
      if (!r.ok) throw new Error(`${source}: ${r.status}`);
      return r.json();
    })
  : JSON.parse(readFileSync(source, "utf8"));

function deref(node, seen = 0) {
  if (!node || typeof node !== "object" || !node.$ref || seen > 20) return node;
  const parts = node.$ref.replace(/^#\//, "").split("/");
  let cur = spec;
  for (const p of parts) cur = cur?.[p.replace(/~1/g, "/").replace(/~0/g, "~")];
  return deref(cur, seen + 1);
}

function typeOf(schema) {
  const s = deref(schema) ?? {};
  if (s.type) return Array.isArray(s.type) ? s.type.filter((t) => t !== "null")[0] ?? "string" : s.type;
  for (const k of ["oneOf", "anyOf", "allOf"]) {
    if (Array.isArray(s[k])) {
      const types = [...new Set(s[k].map(typeOf).filter(Boolean))];
      if (types.length === 1) return types[0];
      if (types.length > 1) return "any";
    }
  }
  if (s.properties) return "object";
  return "any";
}

function oneLine(text, max = 160) {
  if (!text) return undefined;
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Top-level properties of an object schema, following allOf. */
function properties(schema) {
  const s = deref(schema) ?? {};
  const props = {};
  const required = new Set(s.required ?? []);
  for (const part of s.allOf ?? []) {
    const sub = properties(part);
    Object.assign(props, sub.props);
    sub.required.forEach((r) => required.add(r));
  }
  for (const [name, p] of Object.entries(s.properties ?? {})) {
    const d = deref(p) ?? {};
    if (d.readOnly) continue;
    props[name] = { type: typeOf(d), description: oneLine(d.description), enum: d.enum ?? (d.const !== undefined ? [d.const] : undefined) };
  }
  return { props, required: [...required] };
}

const operations = [];
for (const [path, item] of Object.entries(spec.paths ?? {})) {
  const common = (item.parameters ?? []).map(deref);
  for (const method of METHODS) {
    const op = item[method];
    if (!op) continue;
    const params = [...(op.parameters ?? []).map(deref), ...common];
    const byIn = (where) =>
      params
        .filter((p) => p.in === where)
        .map((p) => {
          const s = deref(p.schema) ?? {};
          const type = typeOf(s);
          return {
            name: p.name,
            required: Boolean(p.required),
            type: type === "array" ? typeOf(s.items) : type,
            multiple: type === "array" || undefined,
            description: oneLine(p.description ?? s.description),
            enum: s.enum ?? (type === "array" ? deref(s.items)?.enum : undefined),
          };
        });
    const content = op.requestBody ? Object.keys(op.requestBody.content ?? {}) : [];
    const json = op.requestBody?.content?.["application/json"]?.schema;
    const body = op.requestBody
      ? {
          required: Boolean(op.requestBody.required),
          contentTypes: content,
          fields: json ? properties(json) : undefined,
        }
      : undefined;
    const success = Object.entries(op.responses ?? {}).find(([code]) => /^2/.test(code));
    const responseTypes = success && deref(success[1])?.content ? Object.keys(deref(success[1]).content) : [];
    const ok = success ? deref(success[1]) : undefined;
    const okSchema = ok?.content?.["application/json"]?.schema ? deref(ok.content["application/json"].schema) : undefined;
    operations.push({
      id: op.operationId,
      method: method.toUpperCase(),
      path,
      summary: oneLine(op.summary ?? op.description ?? SUMMARIES[op.operationId], 120),
      deprecated: op.deprecated || undefined,
      pathParams: byIn("path").map((p) => ({ name: p.name, description: p.description })),
      query: byIn("query"),
      headers: byIn("header").filter((h) => !/^(authorization|content-type|content-encoding)$/i.test(h.name)),
      body,
      responseTypes,
      list: Boolean(okSchema?.properties?.data && okSchema?.properties && "next_cursor" in okSchema.properties) || undefined,
    });
  }
}
operations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

const strip = (value) => JSON.parse(JSON.stringify(value, (_, v) => (v === undefined ? undefined : v)));
const header = `// Generated by scripts/sync-spec.mjs from ${/^https?:/.test(source) ? source : "a local merged spec"}. Do not edit by hand.\n`;
const body =
  `${header}import type { Operation } from "../operations.js";\n\n` +
  `export const SPEC_VERSION = ${JSON.stringify(process.argv[3] ?? spec.info?.version ?? "unknown")};\n\n` +
  `export const OPERATIONS: Operation[] = ${JSON.stringify(strip(operations), null, 1)};\n`;
writeFileSync(target, body);
console.log(`wrote ${target}: ${operations.length} operations (spec ${spec.info?.version ?? "?"})`);
