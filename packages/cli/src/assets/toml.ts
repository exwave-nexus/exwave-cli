import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { CliError, EXIT } from "../errors.js";

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const keyText = (key: string) => (BARE_KEY.test(key) ? key : JSON.stringify(key));
const valueText = (value: string | string[]) => (typeof value === "string" ? JSON.stringify(value) : `[${value.map((v) => JSON.stringify(v)).join(", ")}]`);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasComment = (toml: string) => toml.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "").includes("#");

function parses(text: string): boolean {
  try {
    parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The end of the `key = value` that starts at `from`: the shortest text that is valid TOML. */
function valueEnd(text: string, from: number): number | undefined {
  for (let i = from; i < text.length; i++) {
    if (/[\]"']/.test(text[i]!) && parses(text.slice(from, i + 1))) return i + 1;
  }
  return undefined;
}

/**
 * Sets one key of one `[table]` in a TOML text (undefined removes it), and leaves the rest
 * as it is, comments too. The result is read again: when the file is written in a way this
 * does not understand, nothing changes and the error says what to write by hand.
 */
export function setTomlKey(text: string, table: string[], key: string, value: string | string[] | undefined, file: string): string {
  const expected = parse(text) as Record<string, unknown>;
  let at = expected;
  for (const part of table) at = (at[part] ??= parse("")) as Record<string, unknown>;
  if (value === undefined) delete at[key];
  else at[key] = value;

  const name = table.map(keyText).join(".");
  const line = value === undefined ? "" : `${keyText(key)} = ${valueText(value)}`;
  const byHand = () => new CliError(`Could not change ${file} without risking the rest of it. Open it and ${value === undefined ? `remove ${key} from [${name}]` : `set this below [${name}]:\n  ${line}`}`, EXIT.usage);

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const header = new RegExp(`^[ \\t]*\\[[ \\t]*${table.map((p) => `(?:${p}|"${p}")`).join("[ \\t]*\\.[ \\t]*")}[ \\t]*\\][^\\n]*(?:\\n|$)`, "m").exec(text);
  let next: string;
  if (!header) {
    next = value === undefined ? text : `${text.trimEnd()}${text.trim() ? eol + eol : ""}[${name}]${eol}${line}${eol}`;
  } else {
    const start = header.index + header[0].length;
    const following = /^[ \t]*\[/m.exec(text.slice(start));
    // An array's own lines can start with "[" too; the check at the end catches that.
    const end = following ? start + following.index : text.length;
    const section = text.slice(start, end);
    const found = new RegExp(`^[ \\t]*(?:${escaped(key)}|"${escaped(key)}")[ \\t]*=`, "m").exec(section);
    if (found) {
      const from = start + found.index;
      const to = valueEnd(text, from);
      if (to === undefined || hasComment(text.slice(from, to))) throw byHand();
      if (value === undefined) {
        const rest = text.slice(to);
        next = text.slice(0, from) + rest.slice(/^[^\n]*(?:\n|$)/.exec(rest)![0].length);
      } else next = text.slice(0, from) + line + text.slice(to);
    } else if (value === undefined) next = text;
    else {
      const body = section.trimEnd();
      const before = text.slice(0, start).replace(/([^\n])$/, `$1${eol}`);
      next = `${before}${body}${body ? eol : ""}${line}${eol}${section.slice(body.length).replace(/^[ \t]*\r?\n/, "")}${text.slice(end)}`;
    }
  }
  let result: unknown;
  try {
    result = parse(next);
  } catch {
    throw byHand();
  }
  if (!isDeepStrictEqual(result, expected)) throw byHand();
  return next;
}

type Values = Record<string, unknown>;
const isValues = (value: unknown): value is Values => typeof value === "object" && value !== null && !Array.isArray(value);

/** `[section]` with its values, and a `[section.name]` for each table in it. */
function sectionText(section: string, values: Values, eol: string): string {
  const own = Object.entries(values).filter(([, v]) => !isValues(v));
  const tables = Object.entries(values).filter(([, v]) => isValues(v)) as [string, Values][];
  const head = own.length > 0 || tables.length === 0 ? [[`[${section}]`, ...own.map(([k, v]) => `${keyText(k)} = ${JSON.stringify(v)}`)].join(eol)] : [];
  return [...head, ...tables.map(([name, v]) => sectionText(`${section}.${keyText(name)}`, v, eol))].join(eol + eol);
}

/** A copy of the tables with `values` at the end of the path. */
function withValues(tables: Values, [key, ...rest]: string[], values: Values): Values {
  const inside = tables[key!];
  return { ...tables, [key!]: rest.length === 0 ? values : withValues(isValues(inside) ? inside : {}, rest, values) };
}

/**
 * Writes one whole `[section]` with its `[section.…]` tables: in the place of the old ones, or
 * at the end. The rest of the file stays as it is. The result is read again, as above.
 */
export function replaceTomlSection(text: string, path: string[], values: Values, file: string): string {
  const expected = withValues(parse(text), path, values);
  const section = path.map(keyText).join(".");
  const header = path.map((part) => `(?:${escaped(part)}|"${escaped(part)}")`).join("[ \\t]*\\.[ \\t]*");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const written = sectionText(section, values, eol);
  const headers = [...text.matchAll(/^[ \t]*\[.*$/gm)].map((m) => ({ at: m.index, own: new RegExp(`^[ \\t]*\\[[ \\t]*${header}[ \\t]*[.\\]]`).test(m[0]) }));
  // From the last table to the first, so that the earlier positions stay right.
  let next = text;
  let place: number | undefined;
  for (let i = headers.length - 1; i >= 0; i--) {
    if (!headers[i]!.own) continue;
    const from = headers[i]!.at;
    const to = headers[i + 1]?.at ?? text.length;
    // The comments just above the next table belong to that table.
    const body = text.slice(from, to).replace(/(?:[ \t]*(?:#[^\n]*)?\r?\n)*$/, "");
    const kept = i + 1 < headers.length ? text.slice(from + body.length, to).replace(/^[ \t]*\r?\n/, "") : "";
    next = next.slice(0, from) + kept + next.slice(to);
    place = from;
  }
  if (place === undefined) next = `${text.trimEnd()}${text.trim() ? eol + eol : ""}${written}${eol}`;
  else {
    const rest = next.slice(place).replace(/^(?:[ \t]*\r?\n)+/, "");
    next = `${`${next.slice(0, place)}${written}${eol}${rest ? eol + rest : ""}`.trimEnd()}${eol}`;
  }
  try {
    if (isDeepStrictEqual(JSON.parse(JSON.stringify(parse(next))), JSON.parse(JSON.stringify(expected)))) return next;
  } catch {
    // Said below.
  }
  throw new CliError(`Could not change ${file} without risking the rest of it. Open it and write this:\n${written}`, EXIT.usage);
}
