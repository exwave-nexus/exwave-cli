import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLock } from "../src/assets/lock.js";
import { assets, prepareAssetsDeploy } from "../src/commands/assets.js";
import type { Context } from "../src/context.js";
import { FakeAssets, file } from "./assets-fake.js";
import { deployTask } from "../src/commands/tasks.js";
import { P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

let s: FakeAssets;
let origin: string;
beforeEach(async () => {
  s = await FakeAssets.start();
  origin = tempDir();
  git(origin, "init", "--bare", "--quiet", "-b", "main");
});
afterEach(() => s.stop());

const who = { GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "x@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { PATH: process.env.PATH, ...who }, stdio: ["ignore", "pipe", "pipe"] }).toString();
const LOCK = "exwave-assets.lock";

const context = (cwd: string, over: Partial<Context> = {}) => testContext({ cwd, env: { PATH: process.env.PATH, ...who, EXWAVE_API_KEY: "exn_ci" }, fetch: s.fetch, ...over });
const write = (ctx: Context, path: string, text: string) => {
  mkdirSync(dirname(join(ctx.cwd, path)), { recursive: true });
  writeFileSync(join(ctx.cwd, path), text);
};
const read = (ctx: Context, path: string) => (existsSync(join(ctx.cwd, path)) ? readFileSync(join(ctx.cwd, path), "utf8") : undefined);
const said = (ctx: { out: { errors: string[] } }) => ctx.out.errors.join("\n");

/** A repository with Art marked and version 1 pushed and committed. */
async function shared() {
  const ctx = context(tempDir());
  git(ctx.cwd, "init", "--quiet", "-b", "main");
  git(ctx.cwd, "remote", "add", "origin", origin);
  write(ctx, "exwave.toml", `game = "${P1}"\n`);
  write(ctx, "Art/a", "1");
  write(ctx, "Art/a.meta", "guid");
  await assets(ctx, ["add", "Art"], { yes: true });
  await assets(ctx, ["push"], {});
  git(ctx.cwd, "add", "-A");
  git(ctx.cwd, "commit", "-qm", "Start");
  git(ctx.cwd, "push", "-q", "-u", "origin", "main");
  return ctx;
}
function clone(): ReturnType<typeof context> {
  const ctx = context(tempDir());
  git(ctx.cwd, "clone", "-q", origin, ".");
  return ctx;
}

describe("assets in a Git repository", () => {
  it("push writes the version to a small file, and Git leaves out the whole folder", async () => {
    const ann = await shared();
    expect(read(ann, LOCK)).toMatch(new RegExp(`^(# .*\n){2}game = "${P1}"\nversion = 1\n$`));
    expect(git(ann.cwd, "ls-files").trim().split("\n")).toEqual([".gitignore", LOCK, "exwave.toml"]);
    expect(said(ann)).toMatch(/Commit exwave-assets.lock/);
    expect(existsSync(join(ann.cwd, ".git/hooks/pre-commit"))).toBe(false);
    // Nothing new: nothing to commit.
    await assets(ann, ["push"], {});
    expect(git(ann.cwd, "status", "--short")).toBe("");
  });

  it("pull gets the version in the lock file, and another one by its number", async () => {
    const ann = await shared();
    write(ann, "Art/a", "2");
    await assets(ann, ["push"], {});
    const bob = clone();
    await assets(bob, ["pull"], {});
    expect([read(bob, "Art/a"), read(bob, "Art/a.meta")]).toEqual(["1", "guid"]);
    expect(git(bob.cwd, "status", "--short")).toBe("");
    await expect(assets(bob, ["pull", "latest"], {})).rejects.toThrow(/exwave-assets.lock says which version the project uses: 1.*exwave assets merge <number>/);
    await assets(bob, ["pull", "2"], {});
    expect([read(bob, "Art/a"), readLock(join(bob.cwd, LOCK), P1)]).toEqual(["2", [2]]);
    // An earlier commit brings its own version back.
    git(bob.cwd, "checkout", "-q", "--", LOCK);
    await assets(bob, ["pull"], {});
    expect(read(bob, "Art/a")).toBe("1");
  });

  it("ignores a list of files that an older CLI wrote, and another game's version", async () => {
    const ann = await shared();
    write(ann, LOCK, `# Exwave assets\n${"a".repeat(64)} 1 Art/x\n`);
    await assets(ann, ["pull"], {});
    expect(readLock(join(ann.cwd, LOCK), P1)).toEqual([1]);
    write(ann, LOCK, `game = "other"\nversion = 9\n`);
    await assets(ann, ["pull"], {});
    expect(readLock(join(ann.cwd, LOCK), P1)).toEqual([1]);
  });

  it("a push says who made it and what they say, not what the last commit was about", async () => {
    const ann = await shared();
    const bob = clone();
    bob.env.GIT_AUTHOR_NAME = "Bob";
    await assets(bob, ["pull"], {});
    write(bob, "Art/boss", "boss");
    await assets(bob, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ branch: "main", author: "Bob" });
    expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("message");
    expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("commit");
    write(bob, "Art/boss", "boss 2");
    await assets(bob, ["push"], { message: "New boss" });
    expect(s.versions.at(-1)).toMatchObject({ message: "New boss", author: "Bob" });
    // A build is made from its commit.
    ann.env.CI = "true";
    write(ann, "Art/build", "1");
    await assets(ann, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ message: "Start", author: "Ann", commit: git(ann.cwd, "rev-parse", "HEAD").trim() });
  });

  it("offers to keep an older folder out of a new repository, and asks once", async () => {
    const setup = (over: Partial<Context>) => {
      const ctx = context(tempDir(), over);
      write(ctx, "exwave.toml", `game = "${P1}"\n[assets]\nfolders = ["Art"]\n`);
      write(ctx, "Art/a", "1");
      git(ctx.cwd, "init", "--quiet", "-b", "main");
      return ctx;
    };
    const yes = setup({ prompt: scriptedPrompt([], [true]) });
    await assets(yes, ["push"], {});
    expect(read(yes, ".gitignore")).toMatch(/^\/Art\/$/m);

    const prompt = scriptedPrompt([], [false]);
    const no = setup({ prompt });
    await assets(no, ["push"], { force: true });
    await assets(no, ["pull"], {});
    expect(prompt.asked).toHaveLength(1);
    expect(read(no, ".gitignore")).toBeUndefined();

    const script = setup({});
    await assets(script, ["push"], { force: true });
    expect(said(script)).toMatch(/Git does not leave out Art.*exwave assets add Art --yes/);
    expect(read(script, ".gitignore")).toBeUndefined();
    const build = setup({});
    build.env.CI = "true";
    await assets(build, ["push"], { force: true });
    expect(said(build)).not.toMatch(/leave out/);
  });

  it("an env with a game of its own does not touch the file", async () => {
    const ann = await shared();
    write(ann, "exwave.toml", `game = "main-game"\n[assets]\nfolders = ["Art"]\n[envs.dev]\ngame = "${P1}"\n`);
    write(ann, "Art/a", "dev");
    const before = read(ann, LOCK);
    await assets(ann, ["push"], { env: "dev" });
    expect(s.versions).toHaveLength(2);
    expect(read(ann, LOCK)).toBe(before);
  });

  it("asks before it changes .gitignore and takes files out of Git", async () => {
    const prompt = scriptedPrompt([], [false, true]);
    const ctx = context(tempDir(), { prompt });
    git(ctx.cwd, "init", "--quiet");
    write(ctx, "exwave.toml", `game = "${P1}"\n`);
    write(ctx, ".gitignore", "Library/\n");
    write(ctx, "My Art/a", "1");
    write(ctx, "My Art/a.meta", "m");
    git(ctx.cwd, "add", "-A");
    git(ctx.cwd, "commit", "-qm", "Start");
    await assets(ctx, ["add", "My Art"], {});
    expect(read(ctx, ".gitignore")).toBe("Library/\n");
    await assets(ctx, ["add", "My Art"], {});
    expect(prompt.asked[1]).toMatch(/Keep My Art out of Git.*leaves out 2 files/);
    expect(read(ctx, ".gitignore")).toMatch(/^Library\/\n\n# exwave.*\n\/My Art\/\n# exwave.*\n$/);
    expect(git(ctx.cwd, "ls-files").trim().split("\n")).toEqual([".gitignore", "exwave.toml"]);
    expect(read(ctx, "My Art/a")).toBe("1");
    await assets(ctx, ["add", "My Art"], {});
    expect(prompt.asked).toHaveLength(2);
  });

  it("a fresh clone without the folders makes the commit's version live", async () => {
    const ann = await shared();
    const build = () => {
      const ci = clone();
      ci.env.CI = "true";
      return ci;
    };
    const run = async (ctx: Context, flags = {}) => (await prepareAssetsDeploy(ctx, { yes: true, ...flags })).run();
    const first = build();
    await run(first);
    expect(s.live).toMatchObject({ version: 1, commit_version: 1, branch: "main", commit: git(ann.cwd, "rev-parse", "HEAD").trim() });
    expect(git(first.cwd, "status", "--porcelain")).toBe("");

    // Pushed, not committed: it stays out. The deploy still says which commit it is.
    write(ann, "Art/a", "2");
    await assets(ann, ["push"], {});
    await run(build());
    expect(s.live).toMatchObject({ version: 1 });
    git(ann.cwd, "commit", "-qam", "Second");
    git(ann.cwd, "push", "-q");
    // Pulled and then built: only the build is sent, and --complete leaves a pulled folder alone.
    const pulled = build();
    await assets(pulled, ["pull"], {});
    await run(pulled, { complete: true });
    expect(s.posts("/deployments").at(-1)!.body).toMatchObject({ commit_version: 2 });
    expect(s.posts("/deployments/preview").at(-1)!.body).toMatchObject({ files: [], removed: [], based_on: "live", commit_version: 2 });
    expect(s.posts("/deployments/preview").at(-1)!.body).not.toHaveProperty("replace");
    expect(s.text("Art/a", s.live!.version!)).toBe("2");

    // Somebody made another content live by hand, and the next commit changes the same file.
    s.put("hotfix");
    s.versions.push({ number: s.versions.length + 1, files: [file("Art/a", "hotfix"), file("Art/a.meta", "guid")], based_on: 2, author: "Bob" });
    s.goLive({ version: s.versions.length });
    write(ann, "Art/a", "3");
    await assets(ann, ["push"], {});
    git(ann.cwd, "commit", "-qam", "Third");
    git(ann.cwd, "push", "-q");
    const live = s.versions.length - 1;
    await expect(run(build())).rejects.toThrow(new RegExp(`Nothing was deployed: a file was made live outside your project.* changed Art/a.*exwave assets merge ${live} on your computer.*--force`));
    // Its advice works, with --complete too.
    await deployTask(build(), ["assets"], { yes: true, force: true, complete: true, dryRun: true });
    // A person can choose, and --force is the project's side.
    const prompt = scriptedPrompt([1], [true]);
    ann.prompt = prompt;
    await (await prepareAssetsDeploy(ann, {})).run();
    expect(prompt.asked[0]).toMatch(/Art\/a changed in the live version and in your project.* your project \| the live version/);
    expect(s.text("Art/a", s.live!.version!)).toBe("hotfix");
    s.keptLive = { files: 1, examples: ["Art/a"], message: "1 file stays as somebody made it live" };
    write(ann, "Art/a", "4");
    await run(ann, { force: true });
    expect(s.text("Art/a", s.live!.version!)).toBe("4");
    expect(said(ann)).toMatch(/1 file stays as somebody made it live/);
  });

  it("a person's deploy sends what changed first, then puts the lock file's version on what is live", async () => {
    const ann = await shared();
    write(ann, "Art/a", "2");
    await (await prepareAssetsDeploy(ann, { dryRun: true })).run();
    expect(s.posts("/deployments/preview").at(-1)!.body).toEqual({ files: [file("Art/a", "2")], removed: [], based_on: "live", commit_version: 1 });
    expect(s.versions).toHaveLength(1);
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(readLock(join(ann.cwd, LOCK), P1)).toEqual([2]);
    expect(s.posts("/deployments").at(-1)!.body).toMatchObject({ version: 2, commit_version: 2 });
    // Nothing changed here: nothing is pushed.
    const pushes = () => s.posts("/versions").filter((c) => (c.body as { git?: boolean }).git).length;
    const before = pushes();
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(pushes()).toBe(before);
  });

  describe("exwave assets merge", () => {
    const save = (ctx: Context, message: string) => git(ctx.cwd, "commit", "-qam", message);
    const push = async (ctx: Context, files: Record<string, string>, message: string) => {
      for (const [path, text] of Object.entries(files)) write(ctx, path, text);
      await assets(ctx, ["push"], {});
      save(ctx, message);
    };
    const names = () => s.versions.at(-1)!.files.map((f) => f.path).filter((f) => !f.endsWith(".meta"));
    const sent = () => s.posts("/versions").at(-1)!.body;
    /** Version 2 on main and version 3 on the branch boss, both from version 1. */
    async function twoSides(main: Record<string, string>, boss: Record<string, string>) {
      const ann = await shared();
      await push(ann, main, "Main");
      git(ann.cwd, "checkout", "-q", "-b", "boss", "HEAD~1");
      await assets(ann, ["pull"], {});
      await push(ann, boss, "Boss");
      return ann;
    }

    it.each([
      ["merge", ["merge", "main"], 3, 2],
      // During a rebase and a cherry-pick, "ours" is the commit that the work goes on top of.
      ["rebase", ["rebase", "main"], 2, 3],
      ["cherry-pick", ["cherry-pick", "main"], 3, 2],
    ])("joins both sides of a conflict in a %s", async (_, command, ours, theirs) => {
      const ann = await twoSides({ "Art/main": "m" }, { "Art/boss": "b" });
      write(ann, "Art/unsent", "u");
      expect(() => git(ann.cwd, ...command)).toThrow();
      for (const stopped of [assets(ann, ["pull"], {}), assets(ann, ["push"], {}), prepareAssetsDeploy(ann, { yes: true })]) {
        await expect(stopped).rejects.toThrow(/Git has a conflict in exwave-assets.lock: .*exwave assets merge/);
      }
      await assets(ann, ["merge"], {});
      expect(sent()).toMatchObject({ git: true, based_on: ours, merge: theirs, merge_base: 1, files: [], removed: [] });
      expect(names()).toEqual(["Art/a", "Art/boss", "Art/main"]);
      expect([read(ann, "Art/main"), read(ann, "Art/boss"), read(ann, "Art/unsent")]).toEqual(["m", "b", "u"]);
      expect(readLock(join(ann.cwd, LOCK), P1)).toEqual([4]);
      expect(said(ann)).toMatch(/Run git add exwave-assets.lock/);
      // The files made here go with the next push.
      git(ann.cwd, "add", LOCK);
      await assets(ann, ["push"], {});
      expect(names()).toContain("Art/unsent");
    });

    it("a revert with a conflict takes only its own files back", async () => {
      const ann = await shared();
      await push(ann, { "Art/bad": "x" }, "Bad");
      await push(ann, { "Art/good": "g" }, "Good");
      expect(() => git(ann.cwd, "revert", "--no-edit", "HEAD~1")).toThrow();
      await assets(ann, ["merge"], {});
      expect(sent()).toMatchObject({ based_on: 3, merge: 1, merge_base: 2 });
      expect(names()).toEqual(["Art/a", "Art/good"]);
      expect(read(ann, "Art/bad")).toBeUndefined();
    });

    it("a revert or a switch without a conflict needs only a pull", async () => {
      const ann = await twoSides({ "Art/main": "m" }, { "Art/boss": "b" });
      git(ann.cwd, "switch", "-q", "main");
      await assets(ann, ["pull"], {});
      expect([read(ann, "Art/main"), read(ann, "Art/boss")]).toEqual(["m", undefined]);
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      await assets(ann, ["pull"], {});
      expect(read(ann, "Art/main")).toBeUndefined();
      write(ann, "Art/next", "n");
      await assets(ann, ["push"], {});
      expect([sent(), names()]).toMatchObject([{ git: true, based_on: 1 }, ["Art/a", "Art/next"]]);
    });

    it("asks which version of a file to take, and stops without someone to ask", async () => {
      const ann = await twoSides({ "Art/a": "main's" }, { "Art/a": "boss's" });
      expect(() => git(ann.cwd, "merge", "main")).toThrow();
      await expect(assets(ann, ["merge"], {})).rejects.toThrow(/Nothing was changed: version 3 and version 2 changed the same files.*--force to keep version 3's/);
      expect(read(ann, LOCK)).toMatch(/<<<<<<</);
      const prompt = scriptedPrompt([1]);
      await assets({ ...ann, prompt }, ["merge"], {});
      expect(prompt.asked[0]).toMatch(/Art\/a changed in version 3 and in version 2.* version 3 \| version 2/);
      expect([s.text("Art/a"), read(ann, "Art/a")]).toEqual(["main's", "main's"]);
    });

    it("brings another version into the project by its number", async () => {
      const ann = await shared();
      s.put("hot");
      s.versions.push({ number: 2, files: [...s.versions[0]!.files, file("Art/hotfix", "hot")], based_on: 1 });
      await expect(assets(ann, ["merge"], {})).rejects.toThrow(/no conflict.*exwave assets merge 42/);
      await push(ann, { "Art/mine": "m" }, "Mine");
      await assets(ann, ["merge", "2"], {});
      expect(sent()).toMatchObject({ git: true, based_on: 3, merge: 2 });
      expect(sent()).not.toHaveProperty("merge_base");
      expect([names(), read(ann, "Art/hotfix")]).toEqual([["Art/a", "Art/hotfix", "Art/mine"], "hot"]);
      expect(said(ann)).toMatch(/Commit exwave-assets.lock/);
    });
  });

  it("deploy says which branch and commit the version comes from", async () => {
    const ann = await shared();
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ version: 1, branch: "main", commit: git(ann.cwd, "rev-parse", "HEAD").trim(), author: "Ann" });
  });
});
