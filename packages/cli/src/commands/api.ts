import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { type CallInput, type CallResult, ApiClient } from "../client.js";
import { AREAS, type CommandEntry, COMMANDS, GROUPS, HAND_WRITTEN, NOT_YET_IN_THE_API } from "../commands-table.js";
import { loadConfig } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { followLines, formatLine, type LogLine, parseSse } from "../logs.js";
import { findOperation, matchPath, OPERATIONS, type Operation, type Param } from "../operations.js";
import { listTable, render } from "../render.js";
import { bindRemote, organizationAccount } from "../remote.js";
import { sayTarget, targetName } from "./target.js";
import { SPEC_VERSION } from "../generated/operations.js";

/** Flags every API command takes, besides the operation's own. */
const COMMON: Record<string, { value: boolean; multiple?: boolean; short?: string }> = {
  platform: { value: true },
  env: { value: true },
  org: { value: true },
  json: { value: false },
  all: { value: false },
  data: { value: true, short: "d" },
  set: { value: true, multiple: true },
  query: { value: true, multiple: true },
  header: { value: true, multiple: true, short: "H" },
  file: { value: true },
  "content-type": { value: true },
  output: { value: true, short: "o" },
  "idempotency-key": { value: true },
  yes: { value: false, short: "y" },
  help: { value: false, short: "h" },
};

const kebab = (name: string) => name.replace(/_/g, "-").toLowerCase();

/** The longest command whose words start `argv`. */
export function findCommand(argv: string[]): { entry: CommandEntry; rest: string[] } | undefined {
  let best: CommandEntry | undefined;
  for (const entry of COMMANDS) {
    if (entry.words.length > argv.length) continue;
    if (entry.words.every((w, i) => argv[i] === w) && (!best || entry.words.length > best.words.length)) best = entry;
  }
  return best ? { entry: best, rest: argv.slice(best.words.length) } : undefined;
}

/** The arguments a command takes: its path parameters, except `{platform}`. */
export function positionalParams(op: Operation): string[] {
  return op.pathParams.map((p) => p.name).filter((n) => n !== "platform");
}

export interface ParsedArgs {
  positionals: string[];
  common: Record<string, string | string[] | boolean | undefined>;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  fields: Record<string, string>;
}

interface FlagTarget {
  kind: "common" | "query" | "header" | "field";
  name: string;
  value: boolean;
  multiple?: boolean;
  param?: Param;
}

function flagTargets(op: Operation | undefined): Map<string, FlagTarget> {
  const map = new Map<string, FlagTarget>();
  for (const [name, f] of Object.entries(COMMON)) {
    map.set(name, { kind: "common", name, value: f.value, multiple: f.multiple });
    if (f.short) map.set(f.short, { kind: "common", name, value: f.value, multiple: f.multiple });
  }
  if (!op) return map;
  for (const [name, field] of Object.entries(op.body?.fields?.props ?? {})) {
    const t: FlagTarget = { kind: "field", name, value: field.type !== "boolean" };
    for (const alias of [name, kebab(name)]) if (!map.has(alias)) map.set(alias, t);
  }
  for (const h of op.headers) {
    if (h.name.toLowerCase() === "idempotency-key") continue;
    const t: FlagTarget = { kind: "header", name: h.name, value: h.type !== "boolean", param: h };
    map.set(kebab(h.name), t);
  }
  // Query parameters win over body fields of the same name (use --set for those).
  for (const q of op.query) {
    const t: FlagTarget = { kind: "query", name: q.name, value: q.type !== "boolean", multiple: q.multiple || q.type === "object", param: q };
    map.set(q.name, t);
    map.set(kebab(q.name), t);
  }
  return map;
}

/** Parses an API command's own arguments: path arguments, then flags. */
export function parseCommandArgs(op: Operation | undefined, argv: string[]): ParsedArgs {
  const targets = flagTargets(op);
  const out: ParsedArgs = { positionals: [], common: {}, query: {}, headers: {}, fields: {} };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith("-") || tok === "-") {
      out.positionals.push(tok);
      continue;
    }
    const long = tok.startsWith("--");
    const body = tok.slice(long ? 2 : 1);
    const eq = body.indexOf("=");
    let name = eq >= 0 ? body.slice(0, eq) : body;
    let inline = eq >= 0 ? body.slice(eq + 1) : undefined;
    let negate = false;
    if (long && !targets.has(name) && name.startsWith("no-") && targets.has(name.slice(3))) {
      name = name.slice(3);
      negate = true;
    }
    const t = targets.get(name);
    if (!t || (!long && name.length !== 1)) throw new UsageError(`Unknown flag ${tok}.${op ? ` See: exwave ${commandFor(op)} --help` : ""}`);
    let value: string | boolean;
    if (!t.value) {
      if (inline !== undefined) value = !/^(false|0|no)$/i.test(inline);
      else if (argv[i + 1] === "true" || argv[i + 1] === "false") value = argv[++i] === "true";
      else value = true;
      if (negate) value = !value;
    } else {
      if (negate) throw new UsageError(`--no-${name} is not a switch.`);
      if (inline === undefined) {
        if (i + 1 >= argv.length) throw new UsageError(`${tok} needs a value.`);
        inline = argv[++i]!;
      }
      value = inline;
    }
    const store = (bucket: Record<string, unknown>, key: string, v: string | boolean) => {
      if (t.multiple) bucket[key] = [...((bucket[key] as string[] | undefined) ?? []), String(v)];
      else bucket[key] = t.kind === "common" ? v : String(v);
    };
    if (t.kind === "common") store(out.common, t.name, value);
    else if (t.kind === "query") {
      if (t.param?.type === "object") {
        // deepObject: --metadata request_id=req_1 → metadata.request_id=req_1
        const s = String(value);
        const e = s.indexOf("=");
        if (e <= 0) throw new UsageError(`--${name} takes key=value.`);
        const key = `${t.name}.${s.slice(0, e)}`;
        out.query[key] = [...((out.query[key] as string[] | undefined) ?? []), s.slice(e + 1)];
      } else store(out.query, t.name, value);
    } else if (t.kind === "header") out.headers[t.name] = String(value);
    else out.fields[t.name] = String(value);
  }
  return out;
}

function convert(raw: string, type: string | undefined, label: string): unknown {
  switch (type) {
    case "string":
      return raw;
    case "integer":
    case "number": {
      const n = Number(raw);
      if (raw.trim() === "" || Number.isNaN(n)) throw new UsageError(`${label} must be a number, got "${raw}".`);
      return n;
    }
    case "boolean":
      if (/^(true|1|yes)$/i.test(raw)) return true;
      if (/^(false|0|no)$/i.test(raw)) return false;
      throw new UsageError(`${label} must be true or false, got "${raw}".`);
    case "null":
      return null;
    default:
      // object, array or any: JSON when it parses, else the text.
      try {
        return JSON.parse(raw);
      } catch {
        if (type === "object" || type === "array") throw new UsageError(`${label} must be JSON, got ${raw}.`);
        return raw;
      }
  }
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = target;
  for (const p of parts.slice(0, -1)) {
    if (typeof cur[p] !== "object" || cur[p] === null) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function readInput(ctx: Context, spec: string): Buffer {
  if (spec === "-") return readFileSync(0);
  return readFileSync(spec.startsWith("@") ? spec.slice(1) : spec);
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** The request body from --data, --file, the field flags and --set. */
export function buildBody(ctx: Context, op: Operation, args: ParsedArgs): { body?: unknown; contentType?: string } {
  if (!op.body) {
    if (args.common.data !== undefined || args.common.file !== undefined || Object.keys(args.fields).length > 0 || args.common.set) {
      throw new UsageError(`${op.id} takes no request body.`);
    }
    return {};
  }
  const types = op.body.contentTypes;
  const wantType = args.common["content-type"] as string | undefined;
  const jsonOk = types.includes("application/json");
  const file = args.common.file as string | undefined;
  if (file !== undefined || (!jsonOk && args.common.data !== undefined)) {
    const src = file ?? String(args.common.data);
    const bytes = readInput(ctx, src);
    const fromExt = IMAGE_TYPES[extname(src.replace(/^@/, "")).toLowerCase()];
    const contentType = wantType ?? (fromExt && types.includes(fromExt) ? fromExt : types.find((t) => t !== "application/json") ?? types[0]);
    return { body: new Uint8Array(bytes), contentType };
  }
  if (!jsonOk) {
    if (op.body.required) throw new UsageError(`${op.id} needs a body: --file <path> (${types.join(", ")}).`);
    return {};
  }
  let body: Record<string, unknown> | unknown[] | undefined;
  if (args.common.data !== undefined) {
    const raw = String(args.common.data);
    const text = raw === "-" || raw.startsWith("@") ? readInput(ctx, raw).toString("utf8") : raw;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch (e) {
      throw new UsageError(`--data is not JSON: ${(e as Error).message}`);
    }
  }
  const props = op.body.fields?.props ?? {};
  for (const [name, raw] of Object.entries(args.fields)) {
    body ??= {};
    (body as Record<string, unknown>)[name] = convert(raw, props[name]?.type, `--${kebab(name)}`);
  }
  for (const pair of (args.common.set as string[] | undefined) ?? []) {
    const e = pair.indexOf("=");
    if (e <= 0) throw new UsageError(`--set takes key=value (dots for nested fields), got "${pair}".`);
    const key = pair.slice(0, e);
    body ??= {};
    setPath(body as Record<string, unknown>, key, convert(pair.slice(e + 1), props[key]?.type ?? "any", `--set ${key}`));
  }
  if (body === undefined) {
    const required = op.body.fields?.required ?? [];
    if (!op.body.required) return {};
    if (required.length > 0) {
      throw new UsageError(`Missing ${required.map((r) => `--${kebab(r)}`).join(", ")}. See: exwave ${commandFor(op)} --help`);
    }
    body = {};
  } else if (!Array.isArray(body)) {
    const missing = (op.body.fields?.required ?? []).filter((r) => !(r in (body as Record<string, unknown>)));
    if (missing.length > 0 && args.common.data === undefined) {
      throw new UsageError(`Missing ${missing.map((r) => `--${kebab(r)}`).join(", ")}. See: exwave ${commandFor(op)} --help`);
    }
  }
  return { body, contentType: "application/json" };
}

export function commandFor(op: Operation): string {
  const entry = COMMANDS.find((c) => c.op === op.id);
  if (entry) return `api ${entry.words.join(" ")}`;
  return HAND_WRITTEN[op.id]?.replace(/^exwave /, "") ?? `api ${op.id}`;
}

/** POSTs that only read: they answer a secret or a preview. */
const READS = new Set(["platforms.postgresql.connection", "platforms.billing.plan_changes.preview"]);

/** The game's own row: its environments, billing, setup and deletion. Never one environment by surprise. */
const aboutTheGame = (op: Operation) => /^\/v1\/platforms\/\{platform\}(\/(environments|billing|setup|deletion)(\/.*)?)?$/.test(op.path);

/** The client and `{platform}` value for an operation. */
export async function target(ctx: Context, op: Operation, args: ParsedArgs, pathPlatform?: string): Promise<{ client: ApiClient; platform?: string; name?: string }> {
  const flags = { platform: args.common.platform as string | undefined, env: args.common.env as string | undefined, org: args.common.org as string | undefined };
  const needsPlatform = op.pathParams.some((p) => p.name === "platform");
  if (needsPlatform) {
    const changes = op.method !== "GET" && !READS.has(op.id);
    const config = loadConfig(ctx.cwd, ctx.env, { platform: pathPlatform ?? flags.platform, envName: flags.env });
    // An address written in the path is exactly that game or environment.
    await bindRemote(ctx, config, flags, { changes, scope: aboutTheGame(op) ? "game" : undefined, fallback: pathPlatform ? "production" : undefined });
    if (changes) sayTarget(ctx, config);
    if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
    return { client: new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, onUnauthorized(ctx)), platform: config.platform, name: targetName(config) };
  }
  const account = await organizationAccount(ctx, flags);
  return { client: new ApiClient(ctx.apiUrl, account.key, ctx.fetch, onUnauthorized(ctx)) };
}

function onUnauthorized(ctx: Context): string {
  return ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login";
}

async function confirmed(ctx: Context, op: Operation, positionals: string[], game?: string): Promise<void> {
  const what = `${op.summary ?? op.id}${positionals.length > 0 ? ` (${positionals.join(", ")})` : ""}${game ? ` in ${game}` : ""}`;
  if (!ctx.prompt) throw new UsageError(`${what}: run again with --yes to confirm.`);
  if (!(await ctx.prompt.confirm(`${what}?`))) throw new CliError("Cancelled.", EXIT.error);
}

/** Runs one operation with parsed arguments and prints its answer. */
async function execute(ctx: Context, op: Operation, args: ParsedArgs, path: Record<string, string>, entry?: CommandEntry, pathPlatform?: string): Promise<number> {
  const names = positionalParams(op);
  const asks = entry?.confirm && !args.common.yes;
  if (asks && !ctx.prompt) await confirmed(ctx, op, names.map((n) => path[n]!));
  const { body, contentType } = buildBody(ctx, op, args);
  const { client, platform, name } = await target(ctx, op, args, pathPlatform);
  if (asks) await confirmed(ctx, op, names.map((n) => path[n]!), name);
  if (platform) path.platform = platform;
  const query: Record<string, string | string[]> = { ...args.query };
  for (const pair of (args.common.query as string[] | undefined) ?? []) {
    const e = pair.indexOf("=");
    if (e <= 0) throw new UsageError(`--query takes name=value, got "${pair}".`);
    query[pair.slice(0, e)] = [...((query[pair.slice(0, e)] as string[] | undefined) ?? []), pair.slice(e + 1)];
  }
  const headers: Record<string, string> = { ...args.headers };
  for (const h of (args.common.header as string[] | undefined) ?? []) {
    const e = h.indexOf(":");
    if (e <= 0) throw new UsageError(`--header takes "Name: value", got "${h}".`);
    headers[h.slice(0, e).trim()] = h.slice(e + 1).trim();
  }
  if (args.common["idempotency-key"]) headers["Idempotency-Key"] = String(args.common["idempotency-key"]);
  const input: CallInput = { path, query, headers, body, contentType };
  const json = Boolean(args.common.json);

  if (args.common.all) {
    if (!op.list) throw new UsageError(`--all works on lists only; ${op.id} is not one.`);
    const data = await client.all(op, input);
    print(ctx, op, { status: 200, contentType: "application/json", json: { data, next_cursor: null } }, json, args);
    return EXIT.ok;
  }
  const result = await client.call(op, input);
  if (result.stream) {
    await stream(ctx, op, result.stream, json);
    return EXIT.ok;
  }
  print(ctx, op, result, json, args);
  return EXIT.ok;
}

async function stream(ctx: Context, op: Operation, body: ReadableStream<Uint8Array>, json: boolean): Promise<void> {
  if (op.id === "logs_tail" && !json) {
    ctx.out.err("Following logs (Ctrl-C to stop; the stream closes after 10 minutes)…");
    await followLines(body, {
      onLines: (lines: LogLine[]) => lines.forEach((l) => ctx.out.out(formatLine(l, ctx.out.color))),
      onDropped: (n) => ctx.out.err(`… ${n} lines skipped under load`),
    });
    return;
  }
  // --json: one JSON object per event (NDJSON).
  for await (const event of parseSse(body)) {
    let data: unknown = event.data;
    try {
      data = JSON.parse(event.data);
    } catch {
      // keep the text
    }
    ctx.out.out(JSON.stringify({ event: event.event, data }));
  }
}

function print(ctx: Context, op: Operation, result: CallResult, json: boolean, args: ParsedArgs): void {
  const output = args.common.output as string | undefined;
  if (result.bytes || result.text !== undefined) {
    const bytes = result.bytes ?? new TextEncoder().encode(result.text);
    if (output && output !== "-") {
      writeFileSync(output, bytes);
      ctx.out.err(`Wrote ${output} (${bytes.byteLength} bytes, ${result.contentType}).`);
      return;
    }
    if (result.text !== undefined || output === "-") {
      if (ctx.out.raw) ctx.out.raw(bytes);
      else ctx.out.out(new TextDecoder().decode(bytes));
      return;
    }
    throw new UsageError(`The answer is ${result.contentType}: pass --output <file> (or --output - for stdout).`);
  }
  if (result.json === undefined) {
    if (json) ctx.out.out(JSON.stringify({ ok: true, status: result.status }));
    else ctx.out.out(`Done: ${op.summary ?? op.id}.`);
    return;
  }
  if (json) {
    ctx.out.out(JSON.stringify(result.json, null, 2));
    return;
  }
  if (op.id === "logs_query") {
    const lines = ((result.json as { data?: LogLine[] }).data ?? []).slice().reverse();
    if (lines.length === 0) ctx.out.err("No lines in this time range.");
    for (const l of lines) ctx.out.out(formatLine(l, ctx.out.color));
  } else if (op.id === "platforms.postgresql.list") {
    const items = ((result.json as { data?: Record<string, unknown>[] }).data ?? []).map(databaseRow);
    for (const line of listTable(items)) ctx.out.out(line);
  } else {
    for (const line of render(result.json)) ctx.out.out(line);
  }
  const next = (result.json as { next_cursor?: unknown })?.next_cursor;
  if (typeof next === "string" && next) ctx.out.err(`More: add --cursor ${next}, or --all for everything.`);
}

/** "off", or MongoDB compatible's state ("installing", "ready", "removing"). */
export function mongodbLabel(mongodb: unknown): string {
  const m = mongodb as { enabled?: boolean; state?: string | null } | undefined;
  if (!m || typeof m !== "object") return "-";
  if (!m.enabled) return m.state ?? "off";
  return m.state ?? "on";
}

/** A database as a row of `exwave api postgres list`, with a MONGODB column. */
function databaseRow(d: Record<string, unknown>): Record<string, unknown> {
  return {
    id: d.id,
    tier: d.tier,
    region: d.region,
    state: d.state,
    compute_state: d.compute_state,
    mongodb: mongodbLabel(d.mongodb),
    created_at: d.created_at,
  };
}

/** `exwave api <area> <command> …`: one developer API operation. */
export async function runCommand(ctx: Context, entry: CommandEntry, argv: string[]): Promise<number> {
  const op = findOperation(entry.op);
  if (!op) throw new CliError(`${entry.op} is not in this CLI's spec (${SPEC_VERSION}).`);
  const args = parseCommandArgs(op, argv);
  if (args.common.help) {
    ctx.out.out(commandHelp(op, entry));
    return EXIT.ok;
  }
  const names = positionalParams(op);
  if (args.positionals.length !== names.length) {
    throw new UsageError(
      `${args.positionals.length < names.length ? "Missing" : "Too many"} arguments. Usage: exwave ${usageLine(op, entry)}`,
    );
  }
  const path: Record<string, string> = {};
  names.forEach((n, i) => (path[n] = args.positionals[i]!));
  return execute(ctx, op, args, path, entry);
}

/**
 * `exwave api <operationId> [args…]` or `exwave api <METHOD> </v1/path>`: any operation
 * of the developer API, by its id or its path. `exwave api list` lists them.
 */
export async function runApi(ctx: Context, argv: string[]): Promise<number> {
  const [first, second, ...more] = argv;
  if (!first || first === "--help" || first === "-h" || first === "help") {
    ctx.out.out(API_HELP);
    return EXIT.ok;
  }
  if (first === "list" || first === "ls") {
    const json = argv.includes("--json");
    if (json) {
      ctx.out.out(JSON.stringify(OPERATIONS.map((o) => ({ id: o.id, method: o.method, path: o.path, summary: o.summary, command: `exwave ${commandFor(o)}` })), null, 2));
      return EXIT.ok;
    }
    for (const line of render(OPERATIONS.map((o) => ({ id: o.id, method: o.method, path: o.path, command: commandFor(o) })))) ctx.out.out(line);
    return EXIT.ok;
  }
  if (/^(GET|POST|PUT|PATCH|DELETE)$/i.test(first)) {
    if (!second) throw new UsageError("Usage: exwave api <METHOD> </v1/path> [flags]");
    const match = matchPath(first, second);
    if (!match) throw new UsageError(`No operation ${first.toUpperCase()} ${second} in this CLI's spec (${SPEC_VERSION}). See: exwave api list`);
    const args = parseCommandArgs(match.op, more);
    if (args.positionals.length > 0) throw new UsageError(`Unexpected argument ${args.positionals[0]}.`);
    const qs = second.split("?")[1];
    if (qs) for (const [k, v] of new URLSearchParams(qs)) args.query[k] = [...((args.query[k] as string[] | undefined) ?? []), v];
    const { platform, ...path } = match.params;
    return execute(ctx, match.op, args, path, COMMANDS.find((c) => c.op === match.op.id), platform);
  }
  const op = findOperation(first);
  if (!op) throw new UsageError(`No operation "${first}". See: exwave api list`);
  return runCommand(ctx, COMMANDS.find((c) => c.op === op.id) ?? { words: ["api", op.id], op: op.id }, argv.slice(1));
}

function usageLine(op: Operation, entry: CommandEntry): string {
  return `${entry.words[0] === "api" ? "" : "api "}${entry.words.join(" ")}${positionalParams(op).map((n) => ` <${n}>`).join("")} [flags]`;
}

export function commandHelp(op: Operation, entry: CommandEntry): string {
  const lines = [`Usage: exwave ${usageLine(op, entry)}`, "", `${op.summary ?? op.id}${op.deprecated ? " (deprecated)" : ""}`, `${op.method} ${op.path}  (operation ${op.id})`];
  const args = op.pathParams.filter((p) => p.name !== "platform");
  if (args.length > 0) {
    lines.push("", "Arguments:");
    for (const p of args) lines.push(`  <${p.name}>${p.description ? `  ${p.description}` : ""}`);
  }
  const flag = (p: Param) =>
    `  --${kebab(p.name)}${p.type === "boolean" ? "" : p.type === "object" ? " key=value" : ` <${p.type ?? "value"}>`}${p.multiple ? " (repeatable)" : ""}${p.required ? " (required)" : ""}` +
    `${p.enum ? ` one of: ${p.enum.join(", ")}` : ""}${p.description ? `\n      ${p.description}` : ""}`;
  if (op.query.length > 0) {
    lines.push("", "Query flags:");
    for (const q of op.query) lines.push(flag(q));
  }
  const headers = op.headers.filter((h) => h.name.toLowerCase() !== "idempotency-key");
  if (headers.length > 0) {
    lines.push("", "Header flags:");
    for (const h of headers) lines.push(flag(h));
  }
  if (op.body) {
    const props = op.body.fields?.props ?? {};
    const required = new Set(op.body.fields?.required ?? []);
    if (op.body.contentTypes.includes("application/json")) {
      lines.push("", `Body (JSON${op.body.required ? ", required" : ""}): field flags, --data '<json>' | --data @file.json | --data -, and --set a.b=value`);
      for (const [name, f] of Object.entries(props)) {
        lines.push(flag({ name, type: f.type, required: required.has(name), enum: f.enum, description: f.description }));
        const note = FLAG_NOTES[`${op.id} ${name}`];
        if (note) lines.push(`      ${note}`);
      }
    } else {
      lines.push("", `Body: --file <path> (${op.body.contentTypes.join(", ")})`);
    }
  }
  lines.push(
    "",
    "Common flags:",
    ...(op.pathParams.some((p) => p.name === "platform") ? ["  --game <slug>            else EXWAVE_GAME, or exwave.toml", "  --env <name>             the environment, such as dev"] : ["  --org <slug>             the organization, when you are logged in to several"]),
    "  --json                   print the API's JSON answer",
    ...(op.list ? ["  --all                    follow next_cursor and print every item"] : []),
    ...(entry.confirm ? ["  --yes                    confirm without asking"] : []),
    ...(op.responseTypes.some((t) => !t.includes("json")) ? ["  --output <file>          where to write the answer (- for stdout)"] : []),
  );
  return lines.join("\n");
}

/** Lines added under a body field's flag in --help, past the spec's one-line description. */
const FLAG_NOTES: Record<string, string> = {
  "platforms.postgresql.create mongodb": "Same roles and passwords as SQL. Change streams are not supported.",
  "platforms.postgresql.objects.create fields": 'For example: --fields \'[{"name":"coins","type":"whole_number","start":0,"min":0}]\'',
  "platforms.postgresql.objects.fields.update min": "To remove a limit: --data '{\"min\": null}'",
  "platforms.postgresql.objects.fields.update max": "To remove a limit: --data '{\"max\": null}'",
};

/** Hand-written commands under `exwave api`, shown in their group's help next to the generated ones. */
const HAND_HELP: Record<string, [string, string][]> = {
  "auth providers": [
    ["auth providers eos get", "Epic Online Services sign-in settings"],
    ["auth providers eos set [--enabled|--disabled] [flags]", "Change them: --product-id, --client-id…, --deployment-id…"],
    ["auth providers steam get", "Steam sign-in settings"],
    ["auth providers steam set [--enabled|--disabled] [flags]", "Change them: --app-id…, --key-kind, --key-stdin"],
    ["auth providers meta get", "Meta Quest sign-in settings"],
    ["auth providers meta set [--enabled|--disabled] [flags]", "Change them: --secret-for, --app-id…"],
  ],
  postgres: [
    ["postgres connect <database_id> [--role app|read_only|owner] [--mongodb] [--print]", "Open psql (or mongosh with --mongodb), else print the URL"],
    ["postgres mongodb on <database_id> [--yes]", "Turn MongoDB compatible on (restarts the database once)"],
    ["postgres mongodb off <database_id> [--yes]", "Turn it off; the database must have no collections"],
  ],
  "auth tokens": [
    ["auth tokens eos --id-token <jwt|->", "Exchange an EOS Connect ID token for a player access token, as a game does"],
    ["auth tokens steam --app-id <id> --ticket <hex|->", "The same with a Steam ticket"],
    ["auth tokens meta --app-id <id> --user-id <id> --nonce <nonce|->", "The same with a Meta user proof"],
  ],
};

/** The commands under `prefix` (one or more words), with or without deeper words. */
function under(prefix: string[]): CommandEntry[] {
  return COMMANDS.filter((c) => c.words.length > prefix.length && prefix.every((w, i) => c.words[i] === w));
}

/** True when some command starts with these words: `auth`, `auth players`… */
export function isGroup(words: string[]): boolean {
  return words.length > 0 && (under(words).length > 0 || Boolean(HAND_HELP[words.join(" ")]));
}

export function isArea(word: string | undefined): boolean {
  return Boolean(word && isGroup([word]));
}

/** Help for a group: its direct commands, then its subgroups with their commands. */
export function areaHelp(area: string | string[]): string {
  const prefix = Array.isArray(area) ? area : [area];
  const key = prefix.join(" ");
  const title = GROUPS[key] ?? AREAS.find((a) => a.name === key)?.title ?? key;
  const rows: [string, string][] = [];
  const section = (words: string[]) => {
    const k = words.join(" ");
    for (const h of HAND_HELP[k] ?? []) rows.push([`  api ${h[0]}`, h[1]]);
    for (const e of under(words).filter((c) => c.words.length === words.length + 1)) {
      const op = findOperation(e.op)!;
      rows.push([`  ${usageLine(op, e).replace(/ \[flags\]$/, "")}`, op.summary ?? op.id]);
    }
  };
  section(prefix);
  const subgroups = [...new Set(under(prefix).filter((c) => c.words.length > prefix.length + 1).map((c) => c.words.slice(0, prefix.length + 1).join(" ")))];
  for (const k of Object.keys(HAND_HELP)) {
    const words = k.split(" ");
    if (words.length === prefix.length + 1 && prefix.every((w, i) => words[i] === w) && !subgroups.includes(k)) subgroups.push(k);
  }
  const blocks: string[] = [];
  const width = (r: [string, string][]) => Math.max(0, ...r.map((x) => x[0].length));
  const format = (r: [string, string][]) => r.map(([a, b]) => `${a.padEnd(width(r))}  ${b}`);
  blocks.push(`exwave api ${key}: ${title}`, "", ...format(rows));
  for (const g of subgroups) {
    const before = rows.length;
    const words = g.split(" ");
    section(words);
    // Deeper groups (auth groups members, game-servers fleets rollouts) inline.
    for (const deeper of [...new Set(under(words).filter((c) => c.words.length > words.length + 1).map((c) => c.words.slice(0, words.length + 1).join(" ")))]) {
      section(deeper.split(" "));
    }
    const added = rows.splice(before);
    blocks.push("", `${GROUPS[g] ?? g}:`, ...format(added));
  }
  const platformLess = ["platforms", "env", "org", "me"].includes(prefix[0]!);
  blocks.push("", `Every command takes --help, --json and ${platformLess ? "--org" : "--game"}.`);
  return blocks.join("\n");
}

export function areasSummary(): string {
  return AREAS.map((a) => `  api ${a.name.padEnd(15)} ${a.title}`).join("\n");
}

export const NOT_YET = NOT_YET_IN_THE_API.map((x) => `  - ${x}`).join("\n");

const API_HELP = `exwave api: call any operation of the Exwave developer API

Usage:
  exwave api <service> <command> [args…] [flags]   One command per operation, e.g. exwave api platforms list
  exwave api list [--json]                         Every operation, with its command
  exwave api <operationId> [args…] [flags]         By id, e.g. exwave api platforms.fleets.get flt_123
  exwave api <METHOD> </v1/path> [flags]           By path, e.g. exwave api GET /v1/platforms/my-game/fleets

The flags are the operation's (see exwave api <command> --help) plus --data, --set,
--query name=value, --header "Name: value", --json and --all.

Services:
${areasSummary()}

Bundled spec: ${SPEC_VERSION}. Reference: https://www.exwave.net/docs/api/`;
