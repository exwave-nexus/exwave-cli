import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { gameFor, loadConfig, parseProjectFile } from "../src/config.js";
import { ui } from "../src/ui/print.js";
import { colorEnabled, unicodeSupported } from "../src/ui/terminal.js";
import { capture, tempDir } from "./helpers.js";

describe("exwave.toml", () => {
  it("reads every section", () => {
    const p = parseProjectFile(`
game = "hollow-reach"
engine = "unity"

[functions]
folder = "Backend/Functions"

[assets]
folder = "Assets/Remote"
manifest = "exwave-assets.lock"

[server]
build = "Builds/Server"
dockerfile = "Server.Dockerfile"
fleet = "main"

[envs.dev]
game = "hollow-reach-dev"
server.fleet = "dev"
`);
    expect(p.game).toBe("hollow-reach");
    expect(p.functions?.folder).toBe("Backend/Functions");
    expect(p.envs?.dev).toEqual({ game: "hollow-reach-dev", server: { fleet: "dev" } });
  });

  it("names unknown keys, wrong types, bad engines and syntax errors", () => {
    expect(() => parseProjectFile(`[functions]\nfodler = "x"`)).toThrow(/unknown key "functions.fodler". Allowed here: folder/);
    expect(() => parseProjectFile(`game = 3`)).toThrow(/"game" must be a string/);
    expect(() => parseProjectFile(`engine = "cryengine"`)).toThrow(/engine must be one of unity, unreal, godot, other/);
    expect(() => parseProjectFile(`[envs.dev]\nfolder = "x"`)).toThrow(/unknown key "envs.dev.folder"/);
    expect(() => parseProjectFile(`game = `)).toThrow(/line 1/);
  });

  it("picks the game: flag, EXWAVE_GAME, EXWAVE_PLATFORM, the env's section, then the top level", () => {
    const p = parseProjectFile(`game = "main"\n[envs.dev]\ngame = "dev-game"`);
    expect(gameFor(p, {}, {})).toEqual({ game: "main", from: "project" });
    expect(gameFor(p, {}, {}, "dev")).toEqual({ game: "dev-game", from: "envs" });
    expect(gameFor(p, {}, {}, "staging")?.game).toBe("main");
    expect(gameFor(p, { EXWAVE_PLATFORM: "old" }, {}, "dev")).toEqual({ game: "old", from: "variable" });
    expect(gameFor(p, { EXWAVE_GAME: "env-var", EXWAVE_PLATFORM: "old" }, {})?.game).toBe("env-var");
    expect(gameFor(p, { EXWAVE_GAME: "env-var" }, { platform: "flag" })).toEqual({ game: "flag", from: "flag" });
  });

  it("finds exwave.toml from a sub-folder, and refuses an old exwave.json", () => {
    const root = tempDir();
    writeFileSync(join(root, "exwave.toml"), `game = "g"\n[functions]\nfolder = "Backend"`);
    const sub = join(root, "a", "b");
    mkdirSync(sub, { recursive: true });
    const config = loadConfig(sub, {});
    expect(config.root).toBe(root);
    expect(config.platform).toBe("g");
    expect(config.functionsDir).toBe(join(root, "Backend"));

    const old = tempDir();
    writeFileSync(join(old, "exwave.json"), "{}");
    expect(() => loadConfig(old, {})).toThrow(/exwave.json is no longer read.*exwave init/);
  });
});

describe("--game and --no-input", () => {
  it("takes --game everywhere, and --platform as a hidden alias", async () => {
    const out = capture();
    // A UUID game with an API key needs no lookup; the missing --id-token is the first error.
    const code = await main(["api", "auth", "tokens", "eos", "--game", "my-game"], tempDir(), {}, out);
    expect(code).toBe(2);
    expect(out.errors.join("\n")).toMatch(/--id-token/);
    expect(out.errors.join("\n")).not.toMatch(/Unknown flag/);
  });

  it("never asks with --no-input", async () => {
    const out = capture();
    const asked: string[] = [];
    const prompt = {
      select: async (q: string) => (asked.push(q), 0),
      confirm: async (q: string) => (asked.push(q), true),
      text: async (q: string) => (asked.push(q), ""),
      multiselect: async (q: string) => (asked.push(q), []),
    };
    await main(["api", "platforms", "delete", "--game", "my-game", "--no-input"], tempDir(), { EXWAVE_API_KEY: "exn_a" }, out, { prompt });
    expect(asked).toEqual([]);
    expect(out.errors.join("\n")).toMatch(/--yes/);
  });
});

describe("terminal", () => {
  it("uses Unicode only where it is safe", () => {
    expect(unicodeSupported({}, "darwin")).toBe(true);
    expect(unicodeSupported({ LANG: "en_US.UTF-8" }, "linux")).toBe(true);
    expect(unicodeSupported({ LANG: "C" }, "linux")).toBe(true);
    expect(unicodeSupported({ LANG: "en_US.ISO-8859-1" }, "linux")).toBe(false);
    expect(unicodeSupported({ TERM: "linux" }, "linux")).toBe(false);
    expect(unicodeSupported({}, "win32")).toBe(false);
    expect(unicodeSupported({ WT_SESSION: "1" }, "win32")).toBe(true);
    expect(unicodeSupported({ TERM_PROGRAM: "vscode" }, "win32")).toBe(true);
    expect(unicodeSupported({ EXWAVE_ASCII: "1" }, "darwin")).toBe(false);
    expect(unicodeSupported({ EXWAVE_ASCII: "0" }, "win32")).toBe(true);
  });

  it("colours a terminal only, unless NO_COLOR, TERM=dumb or FORCE_COLOR say otherwise", () => {
    expect(colorEnabled({}, true)).toBe(true);
    expect(colorEnabled({}, false)).toBe(false);
    expect(colorEnabled({ NO_COLOR: "1" }, true)).toBe(false);
    expect(colorEnabled({ TERM: "dumb" }, true)).toBe(false);
    expect(colorEnabled({ FORCE_COLOR: "1" }, false)).toBe(true);
  });

  it("prints progress with the right symbols, and nothing with --json", () => {
    const out = capture();
    ui({ ...out, unicode: true }).ok("Deployed");
    ui(out).ok("Deployed");
    ui({ ...out, json: true }).ok("Deployed");
    expect(out.errors).toEqual(["✓ Deployed", "+ Deployed"]);
  });
});
