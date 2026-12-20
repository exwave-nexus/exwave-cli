import { applyEdits, type FormattingOptions, modify, type ParseError, parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

/**
 * Pure edits of agent config files: they take the file's text and return the new text, so
 * everything else in the file (other servers, comments, formatting) stays as it was.
 */

export type ReadResult = { ok: true; entry: Record<string, unknown> | undefined } | { ok: false; reason: string };
export type EditResult = { ok: true; text: string; changed: boolean } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- JSON (and JSONC: VS Code's files may hold comments and trailing commas) --------------

function parseRoot(text: string): { ok: true; root: Record<string, unknown> } | { ok: false; reason: string } {
  if (text.trim() === "") return { ok: true, root: {} };
  const errors: ParseError[] = [];
  const root: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) return { ok: false, reason: "it is not valid JSON" };
  if (!isObject(root)) return { ok: false, reason: "it does not hold a JSON object" };
  return { ok: true, root };
}

function formatting(text: string): FormattingOptions {
  const indent = /^([ \t]+)\S/m.exec(text)?.[1];
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (indent?.startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol };
  return { insertSpaces: true, tabSize: indent ? indent.length : 2, eol };
}

/** The entry `root[rootKey][name]`, if any. */
export function readJsonEntry(text: string | undefined, rootKey: string, name: string): ReadResult {
  if (text === undefined) return { ok: true, entry: undefined };
  const parsed = parseRoot(text);
  if (!parsed.ok) return parsed;
  const servers = parsed.root[rootKey];
  if (servers === undefined) return { ok: true, entry: undefined };
  if (!isObject(servers)) return { ok: false, reason: `"${rootKey}" is not an object` };
  const entry = servers[name];
  if (entry !== undefined && !isObject(entry)) return { ok: false, reason: `"${rootKey}.${name}" is not an object` };
  return { ok: true, entry };
}

/**
 * Sets `root[rootKey][name]` to `entry`, creating the file's object when it is missing. An
 * entry that is already there keeps its other keys (headers, say): only `entry`'s keys change.
 */
export function setJsonEntry(
  text: string | undefined,
  rootKey: string,
  name: string,
  entry: Record<string, unknown>,
): EditResult {
  const current = readJsonEntry(text, rootKey, name);
  if (!current.ok) return current;
  const existing = current.entry;
  const differing = Object.keys(entry).filter((k) => JSON.stringify(existing?.[k]) !== JSON.stringify(entry[k]));
  if (existing !== undefined && differing.length === 0) return { ok: true, text: text!, changed: false };
  const base = text === undefined || text.trim() === "" ? "{}\n" : text;
  let next = base;
  if (existing === undefined) {
    next = applyEdits(next, modify(next, [rootKey, name], entry, { formattingOptions: formatting(base) }));
  } else {
    for (const k of differing) {
      next = applyEdits(next, modify(next, [rootKey, name, k], entry[k], { formattingOptions: formatting(base) }));
    }
  }
  if (!next.endsWith("\n")) next += formatting(base).eol ?? "\n";
  return { ok: true, text: next, changed: true };
}

/** Removes `root[rootKey][name]`. */
export function removeJsonEntry(text: string | undefined, rootKey: string, name: string): EditResult {
  const current = readJsonEntry(text, rootKey, name);
  if (!current.ok) return current;
  if (current.entry === undefined || text === undefined) return { ok: true, text: text ?? "", changed: false };
  const edits = modify(text, [rootKey, name], undefined, { formattingOptions: formatting(text) });
  return { ok: true, text: applyEdits(text, edits), changed: true };
}

// ---- TOML (Codex's config.toml) -------------------------------------------------------------

const tomlString = (s: string) => JSON.stringify(s); // a TOML basic string is a JSON string for URLs

/** `[mcp_servers.<name>]` from a parsed config.toml, if any. */
export function readTomlEntry(text: string | undefined, name: string): ReadResult {
  if (text === undefined || text.trim() === "") return { ok: true, entry: undefined };
  let root: Record<string, unknown>;
  try {
    root = parseToml(text) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "it is not valid TOML" };
  }
  const servers = root.mcp_servers;
  if (servers === undefined) return { ok: true, entry: undefined };
  if (!isObject(servers)) return { ok: false, reason: '"mcp_servers" is not a table' };
  const entry = servers[name];
  if (entry !== undefined && !isObject(entry)) return { ok: false, reason: `"mcp_servers.${name}" is not a table` };
  return { ok: true, entry };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The lines of `[mcp_servers.<name>]` and its sub-tables: [start, end) of the line array. */
function tomlSection(lines: string[], name: string): { start: number; end: number; main: number } | undefined {
  const key = `(?:${escapeRe(name)}|"${escapeRe(name)}")`;
  const own = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${key}\\s*\\]\\s*(#.*)?$`);
  const sub = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${key}\\s*\\.`);
  const header = /^\s*\[/;
  const main = lines.findIndex((l) => own.test(l));
  if (main < 0) return undefined;
  let end = main + 1;
  while (end < lines.length && !(header.test(lines[end]!) && !sub.test(lines[end]!))) end++;
  // Blank lines and comments just before the next table belong to it, not to this one.
  while (end > main + 1 && /^\s*(#.*)?$/.test(lines[end - 1]!)) end--;
  return { start: main, end, main };
}

function checkToml(next: string, name: string, url: string | undefined): EditResult {
  const after = readTomlEntry(next, name);
  if (!after.ok) return { ok: false, reason: "the change would not leave valid TOML" };
  if (url === undefined ? after.entry !== undefined : after.entry?.url !== url) {
    return { ok: false, reason: `mcp_servers.${name} is written in a form this command does not edit` };
  }
  return { ok: true, text: next, changed: true };
}

/** Sets `[mcp_servers.<name>] url = …`, keeping any other keys of that table. */
export function setTomlEntry(text: string | undefined, name: string, url: string): EditResult {
  const current = readTomlEntry(text, name);
  if (!current.ok) return current;
  if (current.entry?.url === url) return { ok: true, text: text!, changed: false };
  const source = text ?? "";
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const section = tomlSection(lines, name);
  if (current.entry === undefined) {
    const body = source.replace(/\s*$/, "");
    const block = `[mcp_servers.${name}]${eol}url = ${tomlString(url)}${eol}`;
    return checkToml(body === "" ? block : `${body}${eol}${eol}${block}`, name, url);
  }
  if (!section) return { ok: false, reason: `mcp_servers.${name} is written in a form this command does not edit` };
  const urlLine = lines.slice(section.main + 1, section.end).findIndex((l) => /^\s*url\s*=/.test(l));
  if (urlLine >= 0) lines[section.main + 1 + urlLine] = `url = ${tomlString(url)}`;
  else lines.splice(section.main + 1, 0, `url = ${tomlString(url)}`);
  return checkToml(lines.join(eol), name, url);
}

/** Removes `[mcp_servers.<name>]` and its sub-tables. */
export function removeTomlEntry(text: string | undefined, name: string): EditResult {
  const current = readTomlEntry(text, name);
  if (!current.ok) return current;
  if (current.entry === undefined || text === undefined) return { ok: true, text: text ?? "", changed: false };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const section = tomlSection(lines, name);
  if (!section) return { ok: false, reason: `mcp_servers.${name} is written in a form this command does not edit` };
  let { start, end } = section;
  // Take one blank line before the table with it, so no double gap is left behind.
  if (start > 0 && lines[start - 1]!.trim() === "") start--;
  lines.splice(start, end - start);
  let next = lines.join(eol);
  if (next.trim() === "") next = "";
  return checkToml(next, name, undefined);
}
