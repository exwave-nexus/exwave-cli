import { describe, expect, it } from "vitest";
import {
  readJsonEntry,
  readTomlEntry,
  removeJsonEntry,
  removeTomlEntry,
  setJsonEntry,
  setTomlEntry,
} from "../src/mcp/edit.js";

const URL = "https://mcp.exwave.net/mcp";

describe("JSON config edits", () => {
  it("creates the file's object when there is no file", () => {
    const r = setJsonEntry(undefined, "mcpServers", "exwave", { url: URL });
    expect(r.ok && JSON.parse(r.text)).toEqual({ mcpServers: { exwave: { url: URL } } });
    expect(r.ok && r.text.endsWith("\n")).toBe(true);
  });

  it("keeps other servers, other keys and the file's indentation", () => {
    const text = '{\n    "theme": "dark",\n    "mcpServers": {\n        "github": { "url": "https://gh" }\n    }\n}\n';
    const r = setJsonEntry(text, "mcpServers", "exwave", { url: URL });
    if (!r.ok) throw new Error(r.reason);
    expect(JSON.parse(r.text)).toEqual({ theme: "dark", mcpServers: { github: { url: "https://gh" }, exwave: { url: URL } } });
    expect(r.text).toContain('\n        "exwave": {');
    expect(r.text.startsWith('{\n    "theme": "dark",')).toBe(true);
  });

  it("keeps comments and trailing commas (VS Code's JSONC)", () => {
    const text = '// my servers\n{\n  "servers": {\n    // GitHub\n    "github": { "type": "http", "url": "https://gh" },\n  },\n}\n';
    const r = setJsonEntry(text, "servers", "exwave", { type: "http", url: URL });
    if (!r.ok) throw new Error(r.reason);
    expect(r.text).toContain("// my servers");
    expect(r.text).toContain("// GitHub");
    expect(readJsonEntry(r.text, "servers", "exwave")).toEqual({ ok: true, entry: { type: "http", url: URL } });
  });

  it("reports no change when the entry is already there, and keeps its extra keys on update", () => {
    const same = '{ "mcpServers": { "exwave": { "url": "https://mcp.exwave.net/mcp" } } }';
    expect(setJsonEntry(same, "mcpServers", "exwave", { url: URL })).toEqual({ ok: true, text: same, changed: false });
    const other = '{ "mcpServers": { "exwave": { "url": "https://old", "headers": { "x": "1" } } } }';
    const r = setJsonEntry(other, "mcpServers", "exwave", { url: URL });
    expect(r.ok && JSON.parse(r.text)).toEqual({ mcpServers: { exwave: { url: URL, headers: { x: "1" } } } });
  });

  it("refuses a file it can't parse, or one of the wrong shape", () => {
    expect(setJsonEntry("{ nope", "mcpServers", "exwave", { url: URL })).toEqual({ ok: false, reason: "it is not valid JSON" });
    expect(setJsonEntry("[]", "mcpServers", "exwave", { url: URL }).ok).toBe(false);
    expect(setJsonEntry('{ "mcpServers": [] }', "mcpServers", "exwave", { url: URL }).ok).toBe(false);
  });

  it("removes only its entry", () => {
    const text = '{\n  "mcpServers": {\n    "github": { "url": "https://gh" },\n    "exwave": { "url": "https://mcp.exwave.net" }\n  }\n}\n';
    const r = removeJsonEntry(text, "mcpServers", "exwave");
    expect(r.ok && JSON.parse(r.text)).toEqual({ mcpServers: { github: { url: "https://gh" } } });
    expect(removeJsonEntry('{"mcpServers":{}}', "mcpServers", "exwave")).toMatchObject({ ok: true, changed: false });
    expect(removeJsonEntry(undefined, "mcpServers", "exwave")).toMatchObject({ ok: true, changed: false });
  });
});

describe("TOML config edits (Codex)", () => {
  const config = `# Codex settings
model = "gpt-5"

[mcp_servers.github]
command = "gh-mcp"

[profiles.fast] # a comment
model = "mini"
`;

  it("appends a table and keeps everything else byte for byte", () => {
    const r = setTomlEntry(config, "exwave", URL);
    if (!r.ok) throw new Error(r.reason);
    expect(r.text.startsWith(config.trimEnd())).toBe(true);
    expect(r.text.endsWith(`\n\n[mcp_servers.exwave]\nurl = "${URL}"\n`)).toBe(true);
    expect(readTomlEntry(r.text, "exwave")).toEqual({ ok: true, entry: { url: URL } });
  });

  it("creates the file content from nothing", () => {
    expect(setTomlEntry(undefined, "exwave", URL)).toEqual({ ok: true, text: `[mcp_servers.exwave]\nurl = "${URL}"\n`, changed: true });
  });

  it("updates the url in place, keeping the table's other keys", () => {
    const text = `[mcp_servers.exwave]\nurl = "https://old"\nbearer_token_env_var = "T"\n\n[other]\nx = 1\n`;
    const r = setTomlEntry(text, "exwave", URL);
    if (!r.ok) throw new Error(r.reason);
    expect(r.text).toBe(`[mcp_servers.exwave]\nurl = "${URL}"\nbearer_token_env_var = "T"\n\n[other]\nx = 1\n`);
    expect(setTomlEntry(r.text, "exwave", URL)).toMatchObject({ ok: true, changed: false });
  });

  it("removes the table and its sub-tables, and nothing else", () => {
    const added = setTomlEntry(config, "exwave", URL);
    if (!added.ok) throw new Error(added.reason);
    const r = removeTomlEntry(added.text, "exwave");
    expect(r.ok && r.text).toBe(config);
    const nested = `a = 1\n\n[mcp_servers.exwave]\nurl = "x"\n\n[mcp_servers.exwave.tools.search]\nenabled = true\n\n# next\n[b]\nc = 2\n`;
    const r2 = removeTomlEntry(nested, "exwave");
    expect(r2.ok && r2.text).toBe(`a = 1\n\n# next\n[b]\nc = 2\n`);
  });

  it("refuses invalid TOML and forms it does not edit", () => {
    expect(setTomlEntry("model = ", "exwave", URL)).toEqual({ ok: false, reason: "it is not valid TOML" });
    const inline = `mcp_servers = { exwave = { url = "https://old" } }\n`;
    expect(setTomlEntry(inline, "exwave", URL).ok).toBe(false);
    expect(removeTomlEntry(inline, "exwave").ok).toBe(false);
  });
});
