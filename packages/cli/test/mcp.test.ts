import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Context } from "../src/context.js";
import { type System, shortPath, vscodeUserDir } from "../src/mcp/agents.js";
import { mcpCommand, offerMcpSetup } from "../src/mcp/index.js";
import type { Ask } from "../src/mcp/terminal.js";
import { capture, tempDir } from "./helpers.js";

const URL = "https://mcp.exwave.net/mcp";

interface Machine {
  sys: System;
  home: string;
  cwd: string;
  calls: string[][];
}

/** A temp HOME and project, with the given programs "on PATH" and fake claude/codex runs. */
function machine(programs: string[] = [], code = 0): Machine {
  const home = tempDir("exwave-home-");
  const cwd = tempDir("exwave-game-");
  const calls: string[][] = [];
  const sys: System = {
    home,
    cwd,
    platform: "linux",
    env: { HOME: home },
    which: (c) => (programs.includes(c) ? `/usr/bin/${c}` : undefined),
    exec: async (file, args) => {
      calls.push([file, ...args]);
      return { code, output: code === 0 ? "ok" : "Error: something broke" };
    },
  };
  return { sys, home, cwd, calls };
}

function context(m: Machine, opts: { interactive?: boolean; json?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const out = capture();
  const opened: string[] = [];
  const ctx = {
    cwd: m.cwd,
    env: opts.env ?? {},
    out: { ...out, json: opts.json },
    prompt: opts.interactive ? { select: async () => 0, confirm: async () => true } : undefined,
    openUrl: (u: string) => opened.push(u),
  } as unknown as Context;
  return { ctx, out, opened };
}

/** Answers prompts from a script, recording the questions. */
function scripted(answers: { multiselect?: string[]; select?: string; confirm?: boolean }): Ask & { asked: string[]; initial: string[][] } {
  const asked: string[] = [];
  const initial: string[][] = [];
  return {
    asked,
    initial,
    multiselect: async (m, _c, init) => (asked.push(m), initial.push(init), answers.multiselect),
    select: async (m) => (asked.push(m), answers.select),
    confirm: async (m) => (asked.push(m), answers.confirm),
  };
}

const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));

describe("exwave mcp setup", () => {
  it("writes Cursor, VS Code and Windsurf files for every project, keeping what was there", async () => {
    const m = machine(["code"]);
    mkdirSync(join(m.home, ".cursor"));
    writeFileSync(join(m.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "https://gh" } } }));
    mkdirSync(join(m.home, ".codeium", "windsurf"), { recursive: true });
    const { ctx, out } = context(m);
    const code = await mcpCommand(ctx, ["setup", "--agent", "cursor,vscode,windsurf", "--global"], { sys: m.sys });
    expect(code).toBe(0);
    expect(read(join(m.home, ".cursor", "mcp.json"))).toEqual({ mcpServers: { github: { url: "https://gh" }, exwave: { url: URL } } });
    expect(read(join(vscodeUserDir(m.sys), "mcp.json"))).toEqual({ servers: { exwave: { type: "http", url: URL } } });
    expect(read(join(m.home, ".codeium", "windsurf", "mcp_config.json"))).toEqual({ mcpServers: { exwave: { serverUrl: URL } } });
    expect(out.lines).toContain("  + Cursor: added to ~/.cursor/mcp.json");
    expect(out.lines).toContain("  + VS Code: added to ~/.config/Code/User/mcp.json");
    expect(out.lines).toContain("Sign in:");
    // A second run changes nothing.
    const again = context(m);
    await mcpCommand(again.ctx, ["setup", "--agent", "cursor", "--global"], { sys: m.sys });
    expect(again.out.lines).toContain("  + Cursor: already set up in ~/.cursor/mcp.json");
  });

  it("writes project files with --project, and Windsurf (no project file) for every project", async () => {
    const m = machine();
    const { ctx, out } = context(m);
    await mcpCommand(ctx, ["setup", "--agent", "cursor", "--agent", "vscode,windsurf,codex", "--project"], { sys: m.sys });
    expect(read(join(m.cwd, ".cursor", "mcp.json"))).toEqual({ mcpServers: { exwave: { url: URL } } });
    expect(read(join(m.cwd, ".vscode", "mcp.json"))).toEqual({ servers: { exwave: { type: "http", url: URL } } });
    expect(readFileSync(join(m.cwd, ".codex", "config.toml"), "utf8")).toBe(`[mcp_servers.exwave]\nurl = "${URL}"\n`);
    expect(existsSync(join(m.home, ".codeium", "windsurf", "mcp_config.json"))).toBe(true);
    expect(out.lines.find((l) => l.includes("Windsurf"))).toContain("has no per-project settings");
    expect(out.lines).toContain("  + Cursor: added to .cursor/mcp.json");
  });

  it("runs claude mcp add and codex mcp add when they are on PATH", async () => {
    const m = machine(["claude", "codex"]);
    const { ctx } = context(m);
    await mcpCommand(ctx, ["setup", "--agent", "claude-code,codex", "--global"], { sys: m.sys });
    expect(m.calls).toEqual([
      ["/usr/bin/claude", "mcp", "add", "--transport", "http", "--scope", "user", "exwave", URL],
      ["/usr/bin/codex", "mcp", "add", "exwave", "--url", URL],
    ]);
    const p = machine(["claude"]);
    await mcpCommand(context(p).ctx, ["setup", "--agent", "claude-code", "--project"], { sys: p.sys });
    expect(p.calls).toEqual([["/usr/bin/claude", "mcp", "add", "--transport", "http", "--scope", "project", "exwave", URL]]);
  });

  it("skips claude mcp add when Claude Code already has it, and replaces another URL", async () => {
    const m = machine(["claude"]);
    writeFileSync(join(m.home, ".claude.json"), JSON.stringify({ mcpServers: { exwave: { type: "http", url: URL } } }));
    const { ctx, out } = context(m);
    await mcpCommand(ctx, ["setup", "--agent", "claude-code", "--global"], { sys: m.sys });
    expect(m.calls).toEqual([]);
    expect(out.lines).toContain("  + Claude Code: already set up for every project");
    writeFileSync(join(m.home, ".claude.json"), JSON.stringify({ mcpServers: { exwave: { type: "http", url: "https://old" } } }));
    await mcpCommand(context(m).ctx, ["setup", "--agent", "claude-code", "--global"], { sys: m.sys });
    expect(m.calls.map((c) => c.slice(1, 3))).toEqual([["mcp", "remove"], ["mcp", "add"]]);
  });

  it("without claude on PATH: writes .mcp.json for a project, explains for every project", async () => {
    const m = machine();
    const { ctx, out } = context(m);
    await mcpCommand(ctx, ["setup", "--agent", "claude-code", "--project"], { sys: m.sys });
    expect(read(join(m.cwd, ".mcp.json"))).toEqual({ mcpServers: { exwave: { type: "http", url: URL } } });
    const g = context(m);
    const code = await mcpCommand(g.ctx, ["setup", "--agent", "claude-code", "--global"], { sys: m.sys });
    expect(code).toBe(1);
    expect(g.out.lines.join("\n")).toContain("claude mcp add --transport http --scope user exwave https://mcp.exwave.net/mcp");
  });

  it("leaves a file it can't parse alone and says what to add", async () => {
    const m = machine();
    mkdirSync(join(m.home, ".cursor"));
    const broken = "{ this is not json";
    writeFileSync(join(m.home, ".cursor", "mcp.json"), broken);
    const { ctx, out } = context(m);
    const code = await mcpCommand(ctx, ["setup", "--agent", "cursor", "--global"], { sys: m.sys });
    expect(code).toBe(1);
    expect(readFileSync(join(m.home, ".cursor", "mcp.json"), "utf8")).toBe(broken);
    expect(out.lines[2]).toBe("  x Cursor: left ~/.cursor/mcp.json as it is: it is not valid JSON. Add this by hand:");
    expect(out.lines[3]).toBe('      "mcpServers": { "exwave": {"url":"https://mcp.exwave.net/mcp"} }');
  });

  it("prints the steps for Claude Desktop and claude.ai", async () => {
    const m = machine();
    const { ctx, out } = context(m);
    await mcpCommand(ctx, ["setup", "--agent", "claude-app"], { sys: m.sys });
    expect(out.lines.join("\n")).toContain("Add custom connector");
    expect(out.lines.join("\n")).toContain(URL);
  });

  it("asks which agents (detected ones ticked) and for which projects", async () => {
    const m = machine(["code"]);
    mkdirSync(join(m.home, ".cursor"));
    const { ctx, out } = context(m, { interactive: true });
    const ask = scripted({ multiselect: ["cursor"], select: "project" });
    expect(await mcpCommand(ctx, ["setup"], { sys: m.sys, ask })).toBe(0);
    expect(ask.asked).toEqual(["Which agents should use Exwave?", "For which projects?"]);
    expect(ask.initial[0]).toEqual(["cursor", "vscode"]);
    expect(out.lines.some((l) => l.includes("VS Code") && l.includes("found, not connected"))).toBe(true);
    expect(read(join(m.cwd, ".cursor", "mcp.json"))).toEqual({ mcpServers: { exwave: { url: URL } } });
  });

  it("changes nothing when cancelled", async () => {
    const m = machine(["code"]);
    const { ctx, out } = context(m, { interactive: true });
    await mcpCommand(ctx, ["setup"], { sys: m.sys, ask: scripted({ multiselect: undefined }) });
    expect(out.errors).toEqual(["Cancelled: nothing was changed."]);
    expect(existsSync(join(vscodeUserDir(m.sys), "mcp.json"))).toBe(false);
  });

  it("never asks without a terminal, --no-input or --json: it names the flags", async () => {
    const m = machine(["code"]);
    const ask = scripted({});
    await expect(mcpCommand(context(m).ctx, ["setup"], { sys: m.sys, ask })).rejects.toThrow(/--agent/);
    await expect(mcpCommand(context(m, { interactive: true }).ctx, ["setup", "--no-input"], { sys: m.sys, ask })).rejects.toThrow(
      /--agent/,
    );
    await expect(mcpCommand(context(m).ctx, ["setup", "--agent", "vscode"], { sys: m.sys, ask })).rejects.toThrow(/--global or --project/);
    expect(ask.asked).toEqual([]);
  });

  it("--yes connects every agent found, for every project", async () => {
    const m = machine(["code"]);
    mkdirSync(join(m.home, ".cursor"));
    const { ctx, out } = context(m, { json: true });
    expect(await mcpCommand(ctx, ["setup", "--yes"], { sys: m.sys })).toBe(0);
    const result = JSON.parse(out.lines.join("\n"));
    expect(result.scope).toBe("global");
    expect(result.results.map((r: { id: string; outcome: string }) => [r.id, r.outcome])).toEqual([
      ["cursor", "added"],
      ["vscode", "added"],
    ]);
  });

  it("rejects unknown agents and --project with --global", async () => {
    const m = machine();
    await expect(mcpCommand(context(m).ctx, ["setup", "--agent", "emacs"], { sys: m.sys })).rejects.toThrow(/Unknown agent "emacs"/);
    await expect(mcpCommand(context(m).ctx, ["setup", "--project", "--global"], { sys: m.sys })).rejects.toThrow(/not both/);
  });

  it("uses EXWAVE_MCP_URL when set", async () => {
    const m = machine();
    await mcpCommand(context(m, { env: { EXWAVE_MCP_URL: "https://mcp.test/" } }).ctx, ["setup", "--agent", "cursor", "--project"], {
      sys: m.sys,
    });
    expect(read(join(m.cwd, ".cursor", "mcp.json")).mcpServers.exwave.url).toBe("https://mcp.test");
  });
});

describe("exwave mcp status, remove, url", () => {
  it("status lists each agent with where Exwave is set up", async () => {
    const m = machine(["code"]);
    mkdirSync(join(m.home, ".cursor"));
    writeFileSync(join(m.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { exwave: { url: URL } } }));
    mkdirSync(join(m.cwd, ".vscode"));
    writeFileSync(join(m.cwd, ".vscode", "mcp.json"), JSON.stringify({ servers: { exwave: { type: "http", url: "https://old" } } }));
    mkdirSync(join(m.home, ".codex"));
    writeFileSync(join(m.home, ".codex", "config.toml"), "model = ");
    const { ctx, out } = context(m);
    await mcpCommand(ctx, ["status"], { sys: m.sys });
    expect(out.lines[0]).toBe(`Exwave MCP server: ${URL}`);
    const line = (name: string) => out.lines.find((l) => l.includes(name)) ?? "";
    expect(line("Cursor")).toMatch(/^ {2}\+ Cursor +every project$/);
    expect(line("VS Code")).toContain("! VS Code");
    expect(line("VS Code")).toContain("this project (.vscode/mcp.json), other URL https://old");
    expect(line("Windsurf")).toContain("not found");
    expect(line("Codex")).toContain("~/.codex/config.toml can't be read: it is not valid TOML");

    const j = context(m, { json: true });
    await mcpCommand(j.ctx, ["status", "--json"], { sys: m.sys });
    const status = JSON.parse(j.out.lines.join("\n"));
    const cursor = status.agents.find((a: { id: string }) => a.id === "cursor");
    expect(cursor).toMatchObject({ detected: true, global: { configured: true, url: URL }, project: { configured: false } });
  });

  it("remove takes Exwave out of the files and agents that have it", async () => {
    const m = machine(["claude"]);
    mkdirSync(join(m.home, ".cursor"));
    writeFileSync(join(m.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "x" }, exwave: { url: URL } } }));
    writeFileSync(join(m.home, ".claude.json"), JSON.stringify({ mcpServers: { exwave: { type: "http", url: URL } } }));
    const { ctx, out } = context(m);
    expect(await mcpCommand(ctx, ["remove", "--yes"], { sys: m.sys })).toBe(0);
    expect(read(join(m.home, ".cursor", "mcp.json"))).toEqual({ mcpServers: { github: { url: "x" } } });
    expect(m.calls).toEqual([["/usr/bin/claude", "mcp", "remove", "--scope", "user", "exwave"]]);
    expect(out.lines).toContain("  + Cursor: removed from ~/.cursor/mcp.json");
    writeFileSync(join(m.home, ".claude.json"), "{}"); // what the real claude mcp remove leaves
    const after = context(m);
    await expect(mcpCommand(after.ctx, ["remove"], { sys: m.sys })).resolves.toBe(0);
    expect(after.out.lines[0]).toContain("No agent has Exwave set up");
  });

  it("url prints the server URL, through the CLI's dispatch", async () => {
    const out = capture();
    expect(await main(["mcp", "url"], tempDir(), {}, out)).toBe(0);
    expect(out.lines).toEqual([URL]);
    const help = capture();
    expect(await main(["mcp"], tempDir(), {}, help)).toBe(0);
    expect(help.lines[0]).toContain("exwave mcp setup");
    const bad = capture();
    expect(await main(["mcp", "nope"], tempDir(), {}, bad)).toBe(2);
  });
});

describe("shortPath", () => {
  it("shows ~/… for the home folder and project-relative paths inside the project", () => {
    expect(shortPath({ home: "/h", cwd: "/h/game" }, "/h/game/.cursor/mcp.json")).toBe(".cursor/mcp.json");
    expect(shortPath({ home: "/h", cwd: "/h/game" }, "/h/.cursor/mcp.json")).toBe("~/.cursor/mcp.json");
    expect(shortPath({ home: "/h", cwd: "/h" }, "/h/.cursor/mcp.json")).toBe("~/.cursor/mcp.json");
    expect(shortPath({ home: "/h", cwd: "/srv" }, "/etc/x")).toBe("/etc/x");
  });
});

describe("offerMcpSetup (for exwave init)", () => {
  it("asks first, defaults to no, and stays quiet without a terminal", async () => {
    const m = machine(["code"]);
    const no = scripted({ confirm: false });
    await offerMcpSetup(context(m, { interactive: true }).ctx, { sys: m.sys, ask: no });
    expect(no.asked).toEqual(["Connect your AI agents to Exwave?"]);
    expect(existsSync(join(vscodeUserDir(m.sys), "mcp.json"))).toBe(false);

    const quiet = scripted({ confirm: true });
    await offerMcpSetup(context(m).ctx, { sys: m.sys, ask: quiet });
    expect(quiet.asked).toEqual([]);

    const yes = scripted({ confirm: true, multiselect: ["vscode"], select: "global" });
    await offerMcpSetup(context(m, { interactive: true }).ctx, { sys: m.sys, ask: yes });
    expect(read(join(vscodeUserDir(m.sys), "mcp.json")).servers.exwave.url).toBe(URL);
  });
});
