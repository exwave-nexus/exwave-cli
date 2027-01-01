import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scan } from "../src/assets/list.js";
import { checkFiles } from "../src/assets/files.js";
import { assetsProject } from "../src/assets/project.js";
import { LocalState } from "../src/assets/state.js";
import { setTomlKey } from "../src/assets/toml.js";
import { assets, ASSETS_HELP, formatBytes, prepareAssetsDeploy } from "../src/commands/assets.js";
import { HAND_SUBCOMMANDS } from "../src/commands-table.js";
import { loadConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { FakeAssets, file, sha } from "./assets-fake.js";
import { deployTask } from "../src/commands/tasks.js";
import { type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

let s: FakeAssets;
beforeEach(async () => {
  s = await FakeAssets.start();
});
afterEach(() => s.stop());

function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const FOLDERS = `[assets]\nfolders = ["Art", "Levels"]\n`;

/** A project without version control. */
function game(files: Record<string, string> = {}, over: Partial<Context> = {}, section = FOLDERS) {
  const ctx = testContext({ env: { EXWAVE_API_KEY: "exn_ci" }, fetch: s.fetch, ...over });
  writeFileSync(join(ctx.cwd, "exwave.toml"), `game = "${P1}"\n\n${section}`);
  for (const [path, text] of Object.entries(files)) write(ctx.cwd, path, text);
  return ctx;
}
const paths = (version = s.versions.length) => s.versions[version - 1]!.files.map((f) => f.path);
const read = (ctx: Context, path: string) => readFileSync(join(ctx.cwd, path), "utf8");
const said = (ctx: { out: { errors: string[] } }) => ctx.out.errors.join("\n");

describe("the files of the assets folders", () => {
  it("refuses paths that leave the folder, and repeats", () => {
    for (const path of ["../x", "/x", "a//b", "a/./b", "a\\b", "c:x", "a\nb"]) {
      expect(() => checkFiles([file(path, "x")], "version 1"), path).toThrow(/cannot be an asset/);
    }
    expect(() => checkFiles([file("a", "x"), file("a", "y")], "version 1")).toThrow(/there twice/);
  });

  it("has every file of the folders but hidden and linked ones, .meta files too, and reads a file again only when it changed", async () => {
    const ctx = game({ "Art/a.png": "a", "Art/a.png.meta": "m", "Art/.git/config": "x", "Art/Thumbs.db": "t", "Levels/deep/one.bin": "1", "Other/no.bin": "n" });
    symlinkSync("/etc/hostname", join(ctx.cwd, "Art/link"));
    const p = assetsProject(loadConfig(ctx.cwd, {}))!;
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(ctx.cwd, "Art/a.png"), old, old);
    const state = LocalState.open(ctx.cwd, P1);
    const { files, links } = await scan(p, state);
    expect([...files.keys()]).toEqual(["Art/a.png", "Art/a.png.meta", "Levels/deep/one.bin"]);
    expect(links).toEqual(["Art/link"]);
    // Same size and same time, but the change time tells.
    write(ctx.cwd, "Art/a.png", "b");
    utimesSync(join(ctx.cwd, "Art/a.png"), old, old);
    expect((await scan(p, state)).files.get("Art/a.png")!.sha256).toBe(sha("b"));
  });

  it("shows sizes", () => {
    expect([0, 1023, 1536, 1024 ** 2 - 1, 5 * 1024 ** 3].map(formatBytes)).toEqual(["0 B", "1023 B", "1.5 KiB", "1.0 MiB", "5.0 GiB"]);
  });
});

describe("editing exwave.toml", () => {
  const set = (text: string, table: string[], key: string, value: string | string[] | undefined) => setTomlKey(text, table, key, value, "exwave.toml");

  it("changes one key and keeps the rest, comments too", () => {
    const text = `game = "g" # mine\n\n[assets] # big files\nfolders = ["Art"] # sources\n# end\n\n[server]\nfleet = "main"\n`;
    expect(set(text, ["assets"], "folders", ["Art", "Levels"])).toBe(text.replace(`["Art"]`, `["Art", "Levels"]`));
    expect(set(text, ["assets"], "manifest", "x.lock")).toBe(text.replace("# end\n", `# end\nmanifest = "x.lock"\n`));
    expect(set(text, ["assets", "tags"], "base-game", ["Art/*"])).toBe(`${text}\n[assets.tags]\nbase-game = ["Art/*"]\n`);
    expect(set(text, ["assets"], "folders", undefined)).toBe(text.replace(`folders = ["Art"] # sources\n`, ""));
    expect(set("", ["assets"], "folders", ["A"])).toBe(`[assets]\nfolders = ["A"]\n`);
    expect(set(`[assets]`, ["assets"], "folders", ["A"])).toBe(`[assets]\nfolders = ["A"]\n`);
  });

  it("reads lists over several lines, and gives up rather than lose something", () => {
    expect(set(`[assets.tags]\na = [\n  "x]",\n  'y',\n]\nb = ["z"]\n`, ["assets", "tags"], "a", ["x]", "y", "w"])).toBe(`[assets.tags]\na = ["x]", "y", "w"]\nb = ["z"]\n`);
    expect(() => set(`[assets.tags]\na = [\n  "x", # why\n]\n`, ["assets", "tags"], "a", ["x", "y"])).toThrow(/Open it and set this below \[assets\.tags\]:\n {2}a = \["x", "y"\]/);
    expect(() => set(`assets = { folders = ["A"] }\n`, ["assets"], "folders", ["B"])).toThrow(/Open it/);
  });

  it("allows tags and access rules as written, and one way to name folders", () => {
    const ctx = game({}, {}, `${FOLDERS}[assets.tags]\nodd = 3\n[access]\nodd = "players"\n[envs.dev.access]\nodd = []\n`);
    expect(loadConfig(ctx.cwd, {}).project).toMatchObject({ assets: { tags: { odd: 3 } }, access: { odd: "players" }, envs: { dev: { access: { odd: [] } } } });
    expect(() => loadConfig(game({}, {}, `[assets]\nfolder = "A"\nfolders = ["B"]\n`).cwd, {})).toThrow(/both folder and folders/);
  });
});

describe("exwave assets without Git", () => {
  it("push sends each content once, then only what changed", async () => {
    const ctx = game({ "Art/a.txt": "same", "Art/copy.txt": "same", "Levels/empty": "", "Levels/one.bin": "one" });
    await assets(ctx, ["push"], {});
    expect([...s.contents.keys()].sort()).toEqual([sha("same"), sha(""), sha("one")].sort());
    expect(paths()).toEqual(["Art/a.txt", "Art/copy.txt", "Levels/empty", "Levels/one.bin"]);
    expect(said(ctx)).toMatch(/Version 1 is in Exwave: 4 files, 3 files sent \(7 B\)/);
    write(ctx.cwd, "Levels/one.bin", "changed");
    s.arrived.clear();
    ctx.out.json = true;
    await assets(ctx, ["push"], {});
    expect([...s.arrived.keys()]).toEqual([sha("changed")]);
    expect(JSON.parse(ctx.out.lines.at(-1)!)).toEqual({ version: 2, name: null, files: 4, bytes: 15, sent: 1, sent_bytes: 7 });
    // The same list again is the same version.
    await assets(ctx, ["push"], {});
    expect(s.versions).toHaveLength(2);
  });

  it("push goes through the whole list when more is missing than Exwave names", async () => {
    const ctx = game(Object.fromEntries(Array.from({ length: 1050 }, (_, i) => [`Art/${i}.txt`, `file ${i}`])));
    await assets(ctx, ["push"], {});
    expect(s.contents.size).toBe(1050);
    expect(s.posts("/versions")).toHaveLength(2);
  });

  it("push --dry-run changes nothing", async () => {
    s.enabled = false;
    const ctx = game({ "Art/a.txt": "a" });
    await assets(ctx, ["push"], { dryRun: true });
    expect(said(ctx)).toMatch(/Would send 1 file \(1 B\)/);
    s.enabled = true;
    await assets(ctx, ["push"], { dryRun: true });
    expect(existsSync(join(ctx.cwd, ".exwave/assets/files.list"))).toBe(false);
    expect([s.versions.length, s.arrived.size]).toEqual([0, 0]);
  });

  it("push tries again when the storage is busy, and stops when a file changes on the way", async () => {
    s.failPuts = 2;
    await assets(game({ "Art/a.txt": "a" }), ["push"], {});
    expect(s.versions).toHaveLength(1);
    s.versions.length = 0;
    const ctx = game({ "Art/a.txt": "before" });
    ctx.fetch = (async (input, init) => {
      if (String(input).endsWith("/contents/uploads")) write(ctx.cwd, "Art/a.txt", "after!");
      return s.fetch(input, init);
    }) as typeof fetch;
    await expect(assets(ctx, ["push"], { force: true })).rejects.toThrow(/Art\/a.txt changed while it was sent/);
    expect(s.contents.has(sha("before"))).toBe(false);
  });

  it("push asks where to keep the files the first time, or names the flag", async () => {
    s.enabled = false;
    await expect(assets(game({ "Art/a": "a" }), ["push"], {})).rejects.toThrow(/--location fr \(or eu\)/);
    await assets(game({ "Art/a": "a" }, { prompt: scriptedPrompt([1]) }), ["push"], {});
    expect(s.location).toBe("fr");
  });

  /** Two computers in step with version 1. */
  const pair = async (over: Partial<Context> = {}) => {
    const ann = game({ "Art/a.txt": "a1", "Art/b.txt": "b1", "Art/old.txt": "old" });
    await assets(ann, ["push"], {});
    const bob = game({}, over);
    await assets(bob, ["pull"], {});
    return { ann, bob };
  };

  it("a push builds on the newest version: a colleague's comes first with a pull", async () => {
    const { ann, bob } = await pair();
    expect([read(bob, "Art/a.txt"), read(bob, "Art/old.txt")]).toEqual(["a1", "old"]);
    write(ann.cwd, "Art/a.txt", "a2");
    rmSync(join(ann.cwd, "Art/old.txt"));
    await assets(ann, ["push"], {});
    expect(s.posts("/versions").at(-1)!.body).toEqual({ based_on: 1, files: [{ ...file("Art/a.txt", "a2"), was: sha("a1") }], removed: [{ path: "Art/old.txt", was: sha("old") }] });
    write(bob.cwd, "Art/b.txt", "b2");
    await expect(assets(bob, ["push"], {})).rejects.toThrow(/not_latest/);
    await expect(assets(bob, ["push"], { force: true })).rejects.toThrow(/not_latest/);
    await assets(bob, ["pull"], {});
    expect([read(bob, "Art/a.txt"), read(bob, "Art/b.txt"), existsSync(join(bob.cwd, "Art/old.txt"))]).toEqual(["a2", "b2", false]);
    await assets(bob, ["push"], {});
    expect([s.text("Art/a.txt"), s.text("Art/b.txt"), s.text("Art/old.txt")]).toEqual(["a2", "b2", undefined]);
    expect(said(bob)).not.toMatch(/not on this computer/);
    await expect(assets(bob, ["merge", "1"], {})).rejects.toThrow(/pull latest/);
  });

  it("asks when a colleague changed the same file, and stops without someone to ask", async () => {
    const prompt = scriptedPrompt([0]);
    const { ann, bob } = await pair({ prompt });
    write(ann.cwd, "Art/a.txt", "ann's");
    await assets(ann, ["push"], {});
    s.versions.at(-1)!.author = "Ann";
    write(bob.cwd, "Art/a.txt", "bob's");
    await assets(bob, ["pull", "latest"], {});
    expect(read(bob, "Art/a.txt")).toBe("bob's");
    await expect(assets({ ...bob, prompt: undefined }, ["push"], {})).rejects.toThrow(/Ann changed Art\/a.txt in version 2.*--force.*--complete/);
    await expect(assets(bob, ["push"], { dryRun: true })).rejects.toThrow(/Nothing was sent/);
    expect(s.versions).toHaveLength(2);
    await assets(bob, ["push"], {});
    expect(prompt.asked).toEqual([expect.stringMatching(/^Ann changed Art\/a.txt in version 2, and you changed it too.* Keep mine \| Take theirs/)]);
    expect(s.text("Art/a.txt")).toBe("bob's");
  });

  it("takes the colleague's side of one file and keeps the other", async () => {
    const prompt = scriptedPrompt([2, 1, 0, 1]);
    const { ann, bob } = await pair({ prompt });
    for (const [ctx, name] of [[ann, "ann"], [bob, "bob"]] as const) for (const f of ["a", "b"]) write(ctx.cwd, `Art/${f}.txt`, name);
    await assets(ann, ["push"], {});
    await assets(bob, ["pull"], {});
    await assets(bob, ["push"], {});
    expect([read(bob, "Art/a.txt"), read(bob, "Art/b.txt"), s.text("Art/a.txt"), s.text("Art/b.txt")]).toEqual(["ann", "bob", "ann", "bob"]);
    // She deletes a file that he changes: his goes when he says so.
    await assets(ann, ["pull"], {});
    rmSync(join(ann.cwd, "Art/old.txt"));
    await assets(ann, ["push"], {});
    write(bob.cwd, "Art/old.txt", "mine");
    await assets(bob, ["pull"], {});
    await assets(bob, ["push"], {});
    expect(existsSync(join(bob.cwd, "Art/old.txt"))).toBe(false);
  });

  it("a computer that never pulled does not overwrite anything", async () => {
    await pair();
    const fresh = game({ "Art/a.txt": "older", "Art/b.txt": "b1" });
    await expect(assets(fresh, ["push"], {})).rejects.toThrow(/changed the same file/);
    await assets(fresh, ["pull"], {});
    expect([read(fresh, "Art/a.txt"), read(fresh, "Art/old.txt")]).toEqual(["older", "old"]);
    await assets(fresh, ["push"], { force: true });
    expect([s.text("Art/a.txt"), s.text("Art/old.txt")]).toEqual(["older", "old"]);
  });

  it("--complete makes the folders here the whole truth, and never empties one", async () => {
    await assets(game({ "Art/a": "a", "Art/old": "o", "Levels/l": "l" }), ["push"], {});
    const ci = game({ "Art/a": "a2" });
    // The lock file can come without Git too, such as in a copy of the project.
    write(ci.cwd, "exwave-assets.lock", `game = "${P1}"\nversion = 1\n`);
    await assets(ci, ["push"], { complete: true });
    expect(s.posts("/versions").at(-1)!.body).toEqual({ based_on: 1, files: [file("Art/a", "a2")], removed: [], replace: ["Art"] });
    expect(paths()).toEqual(["Art/a", "Levels/l"]);
    // Without that file, a build machine that keeps its folders goes on top of the newest version.
    rmSync(join(ci.cwd, "exwave-assets.lock"));
    s.versions.push({ ...s.versions.at(-1)!, number: 3, based_on: 2 });
    write(ci.cwd, "Art/a", "a3");
    await assets(ci, ["push"], { complete: true });
    expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("based_on");
    expect([s.versions.length, s.text("Art/a")]).toEqual([4, "a3"]);
    mkdirSync(join(ci.cwd, "Levels"));
    await expect(assets(ci, ["push"], { complete: true })).rejects.toThrow(/Levels is empty.*Nothing was sent/);
    await expect(assets(ci, ["push"], { complete: true, force: true })).rejects.toThrow(/not both/);
  });

  it("keeps what it knows by game, since an env can have a game of its own", async () => {
    const ctx = game({ "Art/a": "a" });
    await assets(ctx, ["push"], {});
    await expect(assets(ctx, ["push"], { platform: "other-game" })).resolves.toBeUndefined();
    expect(s.posts("/versions").at(-1)!.body).toMatchObject({ files: [{ path: "Art/a", was: null }] });
    expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("based_on");
  });

  it("pull <version> goes back, and never replaces a file Exwave does not have", async () => {
    const ctx = game({ "Art/a.txt": "one" });
    await assets(ctx, ["push"], {});
    write(ctx.cwd, "Art/a.txt", "two");
    await assets(ctx, ["push"], {});
    await assets(ctx, ["pull", "1"], {});
    expect(read(ctx, "Art/a.txt")).toBe("one");
    write(ctx.cwd, "Art/a.txt", "mine");
    await assets(ctx, ["pull", "1"], {});
    expect(read(ctx, "Art/a.txt")).toBe("mine");
    await expect(assets(ctx, ["pull", "2"], { force: true })).rejects.toThrow(/does not have your version of Art\/a.txt/);
    expect(read(ctx, "Art/a.txt")).toBe("mine");
    s.put("mine");
    await assets(ctx, ["pull", "2"], { force: true });
    expect(read(ctx, "Art/a.txt")).toBe("two");
    await expect(assets(ctx, ["pull", "9"], {})).rejects.toThrow(/version_not_found/);
    await expect(assets(ctx, ["pull", "v1"], {})).rejects.toThrow(/version_not_found/);
  });

  it("pull writes only below the assets folders, and leaves no half file", async () => {
    for (const text of ["x", "bad"]) s.put(text);
    s.versions.push({ number: 1, files: [file("Art/.git/hooks/pre-commit", "x"), file("package.json", "x"), file("Art/ok", "x")] });
    const ctx = game();
    await assets(ctx, ["pull"], {});
    expect(said(ctx)).toMatch(/Left out Art\/\.git\/hooks\/pre-commit, package\.json/);
    expect([existsSync(join(ctx.cwd, "package.json")), existsSync(join(ctx.cwd, "Art/.git")), read(ctx, "Art/ok")]).toEqual([false, false, "x"]);
    s.versions.push({ number: 2, files: [file("Art/new", "good")] });
    s.contents.set(sha("good"), Buffer.from("bad"));
    await expect(assets(ctx, ["pull"], {})).rejects.toThrow(/did not arrive whole/);
    expect(existsSync(join(ctx.cwd, "Art/new"))).toBe(false);
    expect(readdirSync(join(ctx.cwd, ".exwave/assets/downloads"))).toEqual([]);
  });

  it("does not write through a link that leaves the assets folder", async () => {
    s.put("x");
    s.versions.push({ number: 1, files: [file("Art/link/evil", "x")] });
    const outside = tempDir();
    const ctx = game({ "Art/a": "a" });
    symlinkSync(outside, join(ctx.cwd, "Art/link"));
    await expect(assets(ctx, ["pull"], {})).rejects.toThrow(/Art\/link is a link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("add marks folders, and moves the paths of today's single folder", async () => {
    const ctx = game({ "Art/a": "a", "Art/Sub/b": "b" }, {}, "");
    await assets(ctx, ["add", "Art/Sub"], {});
    await assets(ctx, ["add", "./Art/"], {});
    expect(read(ctx, "exwave.toml")).toMatch(/\[assets\]\nfolders = \["Art"\]\n/);
    await expect(assets(ctx, ["add", "Nope"], {})).rejects.toThrow(/There is no folder Nope/);
    await expect(assets(ctx, ["add", "../x"], {})).rejects.toThrow(/outside the project/);
    await expect(assets(ctx, ["add", "exwave.toml"], {})).rejects.toThrow(/is a file/);

    const old = game({ "Levels/one": "1", "Art/a": "a" }, {}, `[assets]\nfolder = "Levels" # today\n\n[assets.tags]\nbase = ["one", "*/x"]\n`);
    await assets(old, ["push"], {});
    expect(paths()).toEqual(["one"]);
    await assets(old, ["add", "Art"], {});
    expect(loadConfig(old.cwd, {}).project!.assets).toEqual({ folders: ["Levels", "Art"], tags: { base: ["Levels/one", "Levels/*/x"] } });
    await assets(old, ["push"], {});
    expect(paths()).toEqual(["Art/a", "Levels/one"]);
  });

  it("add accepts a marked folder that is not downloaded here, and no other missing one", async () => {
    const ctx = game({ "Levels/a": "a" });
    await assets(ctx, ["add", "Art"], {});
    expect(read(ctx, "exwave.toml")).toContain(`folders = ["Art", "Levels"]`);
    await expect(assets(ctx, ["add", "Music"], {})).rejects.toThrow(/There is no folder Music/);
  });

  it("tag writes patterns as the list spells paths", async () => {
    const ctx = game({ "Levels/Season2/a": "a" });
    await assets(ctx, ["tag", "season-2", "Levels/Season2/", "Bundles/*/s2_*"], {});
    await assets({ ...ctx, cwd: join(ctx.cwd, "Levels") }, ["tag", "season-2", "Season3"], {});
    expect(loadConfig(ctx.cwd, {}).project!.assets!.tags).toEqual({ "season-2": ["Levels/Season2", "Bundles/*/s2_*", "Levels/Season3"] });
    expect(said(ctx)).toMatch(/Only your team gets these files until[\s\S]*season-2 = \["servers", "players"\]/);
    const single = game({ "Levels/a": "a" }, {}, `[assets]\nfolder = "Levels"\n`);
    await assets(single, ["tag", "all", "Levels"], {});
    await assets(single, ["tag", "main", "Levels/Main"], {});
    expect(loadConfig(single.cwd, {}).project!.assets!.tags).toEqual({ all: ["**"], main: ["Main"] });
  });

  it("ls compares the folders with the list, and shows versions with who gets what", async () => {
    const ctx = game({ "Art/changed": "a", "Art/gone": "g", "Art/same": "s" });
    await assets(ctx, ["push"], {});
    write(ctx.cwd, "Art/changed", "now");
    write(ctx.cwd, "Art/new", "n");
    rmSync(join(ctx.cwd, "Art/gone"));
    const lines = async (args: string[], flags = {}) => {
      ctx.out.lines.length = 0;
      await assets(ctx, args, flags);
      return ctx.out.lines.map((l) => l.replace(/ +/g, " ").trim());
    };
    expect(await lines(["ls"])).toEqual(["PATH SIZE", "Art/changed 3 B changed", "Art/gone not here", "Art/new 1 B new", "Art/same 1 B"]);
    expect((await lines(["ls", "1"]))[1]).toBe("Art/changed 1 B base a, and b or c");
    expect(await lines(["ls"], { versions: true })).toEqual(["VERSION NAME PUSHED BRANCH BY FILES SIZE MESSAGE", "1 2026-01-01 10:00 3 3 B"]);
  });

  it("a version can have a name, which works like its number", async () => {
    const ctx = game({ "Art/a": "one" });
    await assets(ctx, ["push"], { name: "1.4" });
    expect(said(ctx)).toMatch(/Version 1 \(1\.4\) is in Exwave/);
    write(ctx.cwd, "Art/a", "two");
    await expect(assets(ctx, ["push"], { name: "1.4" })).rejects.toThrow(/version_name_taken/);
    await assets(ctx, ["push"], {});
    await assets(ctx, ["pull", "1.4"], {});
    expect(read(ctx, "Art/a")).toBe("one");
    ctx.out.json = true;
    await assets(ctx, ["ls", "1.4"], {});
    expect(JSON.parse(ctx.out.lines.at(-1)!)).toMatchObject({ version: 1, data: [{ path: "Art/a" }] });
  });

  it("a game server gets the live files with its own key, with or without exwave.toml", async () => {
    const dev = game({ "Art/a": "a", "Levels/one": "1", "Levels/two": "2" });
    await (await prepareAssetsDeploy(dev, { yes: true })).run();
    s.serverKey = true;
    const server = testContext({ env: { EXWAVE_API_KEY: "exn_server", EXWAVE_GAME: P1 }, fetch: s.fetch });
    write(server.cwd, "server.cfg", "not ours");
    await assets(server, ["pull"], {});
    expect([read(server, "Art/a"), read(server, "Levels/two"), read(server, "server.cfg")]).toEqual(["a", "2", "not ours"]);
    expect(s.calls.filter((c) => c.method !== "GET").at(-1)!.url).toBe("/game-files/downloads");
    const withFile = game();
    await assets(withFile, ["pull"], {});
    expect(read(withFile, "Levels/one")).toBe("1");
    // The next live version replaces and removes, and earlier ones stay available.
    s.serverKey = false;
    write(dev.cwd, "Art/a", "a2");
    rmSync(join(dev.cwd, "Levels/two"));
    await (await prepareAssetsDeploy(dev, { yes: true })).run();
    s.serverKey = true;
    await assets(server, ["pull"], {});
    expect([read(server, "Art/a"), existsSync(join(server.cwd, "Levels/two")), read(server, "server.cfg")]).toEqual(["a2", false, "not ours"]);
    await assets(server, ["pull", "1"], {});
    expect([read(server, "Art/a"), read(server, "Levels/two")]).toEqual(["a", "2"]);
  });

  it("the command line knows every command that the help names", () => {
    const named = [...ASSETS_HELP.matchAll(/^ {2}assets ([a-z]+)/gm)].map((m) => m[1]!);
    expect(named).toContain("merge");
    expect(HAND_SUBCOMMANDS.assets).toEqual(expect.arrayContaining(named));
  });

  it("publish says what replaced it", async () => {
    await expect(assets(game(), ["publish", "v1"], {})).rejects.toThrow(/exwave deploy assets/);
  });
});

describe("exwave deploy assets", () => {
  const RULES = `${FOLDERS}\n[assets.tags]\nbase = ["Levels"]\nnone = ["Nope"]\n\n[access]\nbase = "players"\n\n[envs.dev.access]\nnone = "players"\n`;
  const deploy = async (ctx: Context, flags = {}) => (await prepareAssetsDeploy(ctx, flags)).run();

  it("says what opens, asks, sends, then goes live with the rules as written", async () => {
    const prompt = scriptedPrompt([], [false, true]);
    const ctx = game({ "Levels/a": "a", "Art/b": "b" }, { prompt }, RULES);
    await expect(prepareAssetsDeploy(ctx, {})).rejects.toThrow(/nothing was deployed/);
    // The team has the files. Players get nothing before the answer.
    expect([s.versions.length, s.deployments.length]).toEqual([1, 0]);
    expect(said(ctx)).toMatch(/2 files \(2 added\), nothing is live yet[\s\S]*1 files open to every player\n[\s\S]*Levels\/a[\s\S]*The tag none covers no file/);
    await deploy(ctx);
    expect(s.posts("/deployments")[0]!.body).toEqual({ version: 1, expected_live: null, tags: { base: ["Levels"], none: ["Nope"] }, access: { base: "players" }, envs: { dev: { access: { none: "players" } } } });
    expect(said(ctx)).toMatch(/Assets version 1 is live: 2 files/);
    // Nothing changed: no question, no new deployment.
    await deploy(ctx);
    expect([prompt.asked.length, s.deployments.length]).toEqual([2, 1]);
  });

  it("the first time, asks for the folder, a tag and who gets it, and writes them down", async () => {
    const first = async (who: number, picks: number[][] = []) => {
      s.versions.length = 0;
      s.deployments.length = 0;
      const prompt = scriptedPrompt([who], [true], ["Levels/Season 2"], picks);
      const ctx = game({ "Levels/Season 2/a": "a" }, { prompt }, "");
      await deploy(ctx);
      return { ctx, prompt, project: loadConfig(ctx.cwd, {}).project! };
    };
    const { ctx, prompt, project } = await first(0);
    expect(prompt.asked).toEqual([
      "Which folder has the files to upload?",
      "A tag that says what these files are",
      "Who can download them? Every player and my game servers | Players in some groups and my game servers | Only my game servers | Nobody but my team, for now",
      expect.stringMatching(/Make these files live/),
    ]);
    expect(project).toMatchObject({ assets: { folders: ["Levels/Season 2"], tags: { "season-2": ["Levels/Season 2"] } }, access: { "season-2": ["servers", "players"] } });
    expect(s.live).toMatchObject({ version: 1, access: { "season-2": ["servers", "players"] } });
    // Then it only asks when something changed.
    await deploy(ctx);
    expect(prompt.asked).toHaveLength(4);
    expect((await first(1, [[0]])).project.access).toEqual({ "season-2": ["servers", "season-pass"] });
    expect((await first(2)).project.access).toEqual({ "season-2": ["servers"] });
    expect((await first(3)).project.access).toEqual({ "season-2": [] });
    await expect(prepareAssetsDeploy(game({}, {}, ""), { yes: true })).rejects.toThrow(/exwave assets add <folder>/);
  });

  it("in a new project, exwave deploy assets links the game first: one command from nothing to live", async () => {
    const studio: FakeOrg = { key: "exn_cli_studio", org: { id: "org-1", slug: "studio", name: "Studio" }, platforms: [{ id: P1, slug: "hollow-reach", name: "Hollow Reach" }] };
    const nexus = fakeNexus([studio]).fetch;
    const prompt = scriptedPrompt([0, 0, 0], [true], ["Levels"]);
    const fetch = ((input, init) => (new URL(String(input)).pathname.includes("/assets") || String(input).startsWith("https://storage.test") ? s.fetch(input, init) : nexus(input, init))) as typeof globalThis.fetch;
    const ctx = testContext({ fetch, prompt, login: loginFor([studio]) });
    write(ctx.cwd, "Levels/a", "a");
    await deployTask(ctx, ["assets"], {});
    expect(prompt.asked[0]).toMatch(/Which game is this folder for/);
    expect(loadConfig(ctx.cwd, {}).project).toMatchObject({ game: "hollow-reach", assets: { folders: ["Levels"] }, access: { levels: ["servers", "players"] } });
    expect(s.live).toMatchObject({ version: 1 });
  });

  it("goes live where only tags and rules were saved so far", async () => {
    s.deployments.push({ id: "dep1", version: null, tags: {}, access: {} });
    const ctx = game({ "Levels/a": "a" });
    await deploy(ctx, { yes: true });
    expect(said(ctx)).toMatch(/nothing is live yet/);
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ version: 1, expected_live: "dep1" });
  });

  it("without a terminal it needs --yes, and leaves out what exwave.toml does not say", async () => {
    const ctx = game({ "Levels/a": "a" });
    await expect(prepareAssetsDeploy(ctx, {})).rejects.toThrow(/Pass --yes/);
    ctx.out.json = true;
    await deploy(ctx, { yes: true });
    expect(s.posts("/deployments")[0]!.body).toEqual({ version: 1, expected_live: null });
    expect(JSON.parse(ctx.out.lines.join("\n"))).toMatchObject({ version: 1, changed: true, deployment: "dep1" });
  });

  it("sends an env's rules as production's when the env is a game of its own", async () => {
    const ctx = game({ "Levels/a": "a" }, {}, `${FOLDERS}[access]\nt = []\n[envs.dev]\ngame = "${P1}"\n[envs.dev.access]\nt = "players"\n[envs.qa.access]\nt = ["qa"]\n`);
    writeFileSync(join(ctx.cwd, "exwave.toml"), read(ctx, "exwave.toml").replace(`game = "${P1}"`, `game = "main-game"`));
    await deploy(ctx, { env: "dev", yes: true });
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ access: { t: [] }, envs: { production: { access: { t: "players" } } } });
    expect((s.posts("/deployments")[0]!.body as { envs: object }).envs).not.toHaveProperty("qa");
  });

  it("names the version that goes live, also when its files are live already", async () => {
    const ctx = game({ "Levels/a": "a" });
    await deploy(ctx, { yes: true, name: "1.4" });
    await deploy(ctx, { yes: true, name: "1.5" });
    expect(s.versions.map((v) => v.name)).toEqual(["1.4", "1.5"]);
    expect(s.live).toMatchObject({ version: 2 });
  });

  it("--yes does not undo somebody else's change: a question or a flag of its own does", async () => {
    const prompt = scriptedPrompt([], [true, false, true, true]);
    const ctx = game({ "Levels/a": "a" }, { prompt }, RULES);
    await deploy(ctx);
    s.undoes = [{ kind: "access", tag: "base", files: 1, examples: ["Levels/a"], message: "base was closed in Nexus" }];
    await expect(prepareAssetsDeploy(ctx, { yes: true })).rejects.toThrow(/base was closed in Nexus.*--undo-changes/);
    await expect(prepareAssetsDeploy(ctx, {})).rejects.toThrow(/nothing was deployed/);
    expect(s.deployments).toHaveLength(1);
    await deploy(ctx);
    expect(prompt.asked.slice(-2)).toEqual([expect.stringMatching(/Undo these changes/), expect.stringMatching(/Make these files live/)]);
    expect(s.posts("/deployments").at(-1)!.body).toMatchObject({ undo_changes: true });
    s.undoes = [{ kind: "access", tag: "base", files: 1, examples: [], message: "again" }];
    await deploy(ctx, { yes: true, undoChanges: true });
    expect(s.deployments).toHaveLength(3);
  });

  it("asks when a change is made in Nexus after the comparison", async () => {
    const ctx = game({ "Levels/a": "a" }, {}, RULES);
    s.beforeDeploy = () => {
      s.undoes = [{ kind: "access", tag: "base", files: 1, examples: [], message: "base was closed in Nexus" }];
    };
    await expect(deploy(ctx, { yes: true })).rejects.toThrow(/base was closed in Nexus/);
    expect(s.deployments).toHaveLength(0);
  });

  it("--dry-run compares and changes nothing, also with --yes, and only for the assets", async () => {
    const ctx = game({ "Levels/a": "a" });
    await deployTask(ctx, ["assets"], { dryRun: true, yes: true });
    expect(said(ctx)).toMatch(/nothing is live yet[^]*Would send 1 file \(1 B\). Nothing was changed/);
    expect([s.versions, s.deployments]).toEqual([[], []]);
    await expect(deployTask(ctx, ["functions", "assets"], { dryRun: true, yes: true })).rejects.toThrow(/--dry-run is for the settings and the assets only/);
    s.enabled = false;
    await expect(deployTask(ctx, ["assets"], { dryRun: true, yes: true, location: "fr" })).rejects.toThrow(/does not use Asset Storage yet/);
    expect(s.enabled).toBe(false);
    await expect(assets(ctx, ["pull"], {})).rejects.toThrow(/Nothing was pushed for this game yet/);
  });

  it("a build machine needs no right to list the organization's games", async () => {
    const ctx = game({ "Levels/a": "a" });
    await deployTask(ctx, ["assets"], { yes: true });
    expect(s.live).toMatchObject({ version: 1 });
  });

  it("asks again with the same key when an answer is lost, so that no second version is made", async () => {
    s.loseVersions = 2;
    await assets(game({ "Levels/a": "a" }), ["push"], {});
    const keys = s.calls.filter((c) => c.method === "POST" && c.url === "/versions").map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys.slice(0, 3)).toEqual([keys[0], keys[0], keys[0]]);
    expect(s.versions).toHaveLength(1);
  });

  it("a member sends files, and learns who makes them live", async () => {
    s.memberKey = true;
    const studio: FakeOrg = { key: "exn_cli_studio", org: { id: "org-1", slug: "studio", name: "Studio" }, platforms: [{ id: P1, slug: "hollow-reach", name: "Hollow Reach" }] };
    const nexus = fakeNexus([studio]).fetch;
    const fetch = ((input, init) => (/\/assets|storage.test/.test(String(input)) ? s.fetch(input, init) : nexus(input, init))) as typeof globalThis.fetch;
    const member = testContext({ fetch, login: loginFor([studio]) });
    write(member.cwd, "exwave.toml", `game = "hollow-reach"\n${FOLDERS}`);
    write(member.cwd, "Levels/a", "a");
    await assets(member, ["push"], {});
    await expect(assets(member, ["push"], { name: "1.4" })).rejects.toThrow(/Only an owner or an admin.*can name a version. Run the command without --name/);
    await expect(deploy(member, { yes: true })).rejects.toThrow(/Only an owner or an admin of the organization can make files live. Version 1 is in Exwave: ask one of them to run exwave deploy assets/);
    expect(said(member)).toMatch(/1 file \(1 added\), nothing is live yet/);
    s.versions.length = 0;
    await expect(deploy(game({ "Levels/a": "a" }), { yes: true })).rejects.toThrow(/EXWAVE_API_KEY may not make files live: in Nexus, give the key Write for Live assets/);
    s.enabled = false;
    await expect(assets(member, ["push"], { location: "fr" })).rejects.toThrow(/can turn on Asset Storage/);
  });

  it("a build machine puts its build on top of what is live", async () => {
    const start = game({ "Levels/a": "a", "Levels/old": "o", "Art/x": "x" });
    await deploy(start, { yes: true });
    // Nobody released this one.
    write(start.cwd, "Art/x", "not yet");
    await assets(start, ["push"], {});
    const ci = (files: Record<string, string>) => {
      const ctx = game(files);
      ctx.env.CI = "true";
      return ctx;
    };
    await deploy(ci({ "Levels/a": "a2" }), { yes: true });
    expect(s.posts("/versions").at(-1)!.body).toEqual({ files: [file("Levels/a", "a2")], removed: [], based_on: "live" });
    expect(paths(s.live!.version!)).toEqual(["Art/x", "Levels/a", "Levels/old"]);
    expect(s.text("Art/x", s.live!.version!)).toBe("x");
    await deploy(ci({ "Levels/a": "a2" }), { yes: true, complete: true });
    expect(s.posts("/versions").at(-1)!.body).toMatchObject({ replace: ["Levels"], based_on: "live" });
    expect(paths(s.live!.version!)).toEqual(["Art/x", "Levels/a"]);
    // The build was skipped: nothing to send, and nothing goes.
    const before = s.deployments.length;
    await deploy(ci({}), { yes: true, complete: true });
    expect([s.deployments.length, paths(s.live!.version!)]).toEqual([before, ["Art/x", "Levels/a"]]);
    // A build that failed leaves an empty folder.
    const failed = ci({});
    mkdirSync(join(failed.cwd, "Levels"));
    await expect(deploy(failed, { yes: true, complete: true })).rejects.toThrow(/Levels is empty/);
  });

  it("a build is made again on what went live meanwhile, and an empty game stays an error", async () => {
    const empty = game({});
    empty.env.CI = "true";
    await expect(deploy(empty, { yes: true })).rejects.toThrow(/There are no files to push in/);
    await deploy(game({ "Levels/a": "a" }), { yes: true });
    const ci = game({ "Art/b": "b" });
    ci.env.CI = "true";
    s.beforeDeploy = () => {
      s.put("hotfix");
      s.versions.push({ number: s.versions.length + 1, files: [file("Levels/a", "hotfix")], based_on: 1 });
      s.goLive({ version: s.versions.length });
    };
    await deploy(ci, { yes: true });
    expect([s.text("Levels/a", s.live!.version!), s.text("Art/b", s.live!.version!)]).toEqual(["hotfix", "b"]);
  });

  it("compares and asks again when something else went live", async () => {
    const prompt = scriptedPrompt([], [true, true, true]);
    const ctx = game({ "Levels/a": "a" }, { prompt }, RULES);
    await deploy(ctx);
    write(ctx.cwd, "Levels/a", "b");
    s.beforeDeploy = () => s.goLive({ version: 1 });
    await deploy(ctx);
    expect(prompt.asked).toHaveLength(3);
    expect(s.live).toMatchObject({ id: "dep3", version: 2 });
  });
});
