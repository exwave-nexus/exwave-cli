import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLock } from "../src/assets/lock.js";
import { assets, prepareAssetsDeploy } from "../src/commands/assets.js";
import type { Context } from "../src/context.js";
import { FakeAssets, file } from "./assets-fake.js";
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

  it("pull gets the version of this commit, and pull latest the newest", async () => {
    const ann = await shared();
    write(ann, "Art/a", "2");
    await assets(ann, ["push"], {});
    const bob = clone();
    await assets(bob, ["pull"], {});
    expect([read(bob, "Art/a"), read(bob, "Art/a.meta")]).toEqual(["1", "guid"]);
    expect(git(bob.cwd, "status", "--short")).toBe("");
    await assets(bob, ["pull", "latest"], {});
    expect([read(bob, "Art/a"), readLock(join(bob.cwd, LOCK), P1)]).toEqual(["2", [2]]);
    // An earlier commit brings its own version back.
    git(bob.cwd, "checkout", "-q", "--", LOCK);
    await assets(bob, ["pull"], {});
    expect(read(bob, "Art/a")).toBe("1");
  });

  it("after a merge conflict in the file, the higher version counts", async () => {
    const ann = await shared();
    const bob = clone();
    await assets(bob, ["pull"], {});
    write(ann, "Art/ann", "ann");
    await assets(ann, ["push"], {});
    git(ann.cwd, "commit", "-qam", "Ann's");
    git(ann.cwd, "push", "-q");
    write(bob, "Art/bob", "bob");
    await assets(bob, ["pull", "latest"], {});
    await assets(bob, ["push"], {});
    git(bob.cwd, "commit", "-qam", "Bob's");
    expect(() => git(bob.cwd, "pull", "-q", "--no-rebase")).toThrow();
    expect(read(bob, LOCK)).toMatch(/<<<<<<</);
    await assets(bob, ["pull"], {});
    expect([read(bob, "Art/ann"), read(bob, "Art/bob"), readLock(join(bob.cwd, LOCK), P1)]).toEqual(["ann", "bob", [3]]);
    expect(read(bob, LOCK)).not.toMatch(/<<<<<<</);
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

  it("work on a branch stays apart until it is merged in Git, then the next push brings it", async () => {
    const ann = await shared();
    git(ann.cwd, "checkout", "-q", "-b", "boss");
    write(ann, "Art/boss", "boss");
    await assets(ann, ["push"], {});
    expect(s.posts("/versions").at(-1)!.body).toMatchObject({ based_on: 1 });
    expect(said(ann)).toMatch(/stays on the Git branch boss until you merge it into main/);
    git(ann.cwd, "commit", "-qam", "Boss");
    // Bob doesn't use the branch, and doesn't get its files.
    const bob = clone();
    await assets(bob, ["pull"], {});
    write(bob, "Art/bob", "bob");
    await assets(bob, ["push"], {});
    expect([s.versions[2]!.on_branch, s.text("Art/boss", 3), s.text("Art/bob", 3)]).toEqual([false, undefined, "bob"]);
    git(bob.cwd, "commit", "-qam", "Bob's");
    git(bob.cwd, "push", "-q");
    // Both sides changed the lock file: only a push joins them.
    git(ann.cwd, "checkout", "-q", "main");
    git(ann.cwd, "pull", "-q");
    expect(() => git(ann.cwd, "merge", "-q", "boss")).toThrow();
    await expect(assets(ann, ["pull"], {})).rejects.toThrow(/two versions after a Git conflict, 3 and 2\. Join them with: exwave assets push/);
    await assets(ann, ["push"], {});
    expect(s.posts("/versions").at(-1)!.body).toMatchObject({ merge: 2 });
    expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("based_on");
    expect([s.text("Art/boss"), s.text("Art/bob"), readLock(join(ann.cwd, LOCK), P1)]).toEqual(["boss", "bob", [4]]);
    await assets(ann, ["pull"], {});
    expect(read(ann, "Art/bob")).toBe("bob");
  });

  it("a branch that Git merged without a conflict is brought in by the next push too", async () => {
    const ann = await shared();
    git(ann.cwd, "checkout", "-q", "-b", "boss");
    write(ann, "Art/boss", "boss");
    await assets(ann, ["push"], {});
    git(ann.cwd, "commit", "-qam", "Boss");
    git(ann.cwd, "checkout", "-q", "main");
    git(ann.cwd, "merge", "-q", "boss");
    await assets(ann, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ number: 3, merged: 2, on_branch: false });
    // This disk has all of it already.
    expect(said(ann)).not.toMatch(/changes from others/);
  });

  it("when Git cannot tell the main branch, every push makes the newest version", async () => {
    const ann = context(tempDir());
    git(ann.cwd, "init", "--quiet", "-b", "dev");
    write(ann, "exwave.toml", `game = "${P1}"\n[assets]\nfolders = ["Art"]\n`);
    write(ann, "Art/a", "1");
    await assets(ann, ["push"], {});
    git(ann.cwd, "add", "exwave.toml", LOCK);
    git(ann.cwd, "commit", "-qm", "Start");
    write(ann, "Art/a", "2");
    await assets(ann, ["push"], {});
    expect(s.versions.map((v) => v.on_branch)).toEqual([false, false]);
    // Both main and master: still a guess.
    git(ann.cwd, "branch", "main");
    git(ann.cwd, "branch", "master");
    write(ann, "Art/a", "3");
    await assets(ann, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ on_branch: false });
    // Only main: dev is work on the side.
    git(ann.cwd, "branch", "-D", "master");
    write(ann, "Art/a", "4");
    await assets(ann, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ on_branch: true });
    expect(said(ann)).toMatch(/stays on the Git branch dev until you merge it into main/);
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

  it("a commit without a branch counts as main's only when main has it", async () => {
    await shared();
    const ci = clone();
    git(ci.cwd, "checkout", "-q", "--detach");
    write(ci, "Art/ci", "1");
    await assets(ci, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ number: 2, on_branch: false });
    // A pull request's merge commit is not on main.
    git(ci.cwd, "commit", "-qam", "Merge");
    write(ci, "Art/ci", "2");
    await assets(ci, ["push"], {});
    expect(s.versions.at(-1)).toMatchObject({ number: 3, on_branch: true, based_on: 2 });
    expect(said(ci)).toMatch(/stays apart, because main does not have this commit/);
  });

  it("on a branch, main's version is joined to the branch's after a merge", async () => {
    const ann = await shared();
    git(ann.cwd, "checkout", "-q", "-b", "boss");
    write(ann, "Art/boss", "boss");
    await assets(ann, ["push"], {});
    write(ann, LOCK, `<<<<<<< HEAD\ngame = "${P1}"\nversion = 2\n||||||| base\ngame = "${P1}"\nversion = 9\n=======\ngame = "${P1}"\nversion = 1\n>>>>>>> main\n`);
    await assets(ann, ["push"], {});
    expect(s.posts("/versions").at(-1)!.body).toMatchObject({ based_on: 2, merge: 1 });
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
    s.versions.push({ number: s.versions.length + 1, files: [file("Art/a", "hotfix"), file("Art/a.meta", "guid")], based_on: 2, on_branch: true, author: "Bob" });
    s.goLive({ version: s.versions.length });
    write(ann, "Art/a", "3");
    await assets(ann, ["push"], {});
    git(ann.cwd, "commit", "-qam", "Third");
    git(ann.cwd, "push", "-q");
    await expect(run(build())).rejects.toThrow(/Nothing was deployed: this commit changes a file that somebody else made live. .* changed Art\/a.*exwave assets pull [0-9]+, then exwave assets push.*commit exwave-assets.lock/);
  });

  describe("after a Git revert", () => {
    const save = (ctx: Context, message: string) => {
      git(ctx.cwd, "commit", "-qam", message);
      git(ctx.cwd, "push", "-q");
    };
    const pushed = (path: string) => s.text(path);
    /** Version 2 changed Art/a and added Art/b, then Git went back to version 1. */
    async function reverted() {
      const ann = await shared();
      write(ann, "Art/a", "2");
      write(ann, "Art/b", "b");
      await assets(ann, ["push"], {});
      save(ann, "Second");
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      git(ann.cwd, "push", "-q");
      return ann;
    }

    it("a push with nothing else takes the changes back, once", async () => {
      const ann = await reverted();
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).toMatchObject({ files: [], removed: [], lock_history: { version: 1, steps: [{ from: 1, to: 2 }, { from: 2, to: 1 }] } });
      expect(said(ann)).toMatch(/went back in Git, so this push takes those changes back for your team too/);
      expect(said(ann)).toMatch(/not the same as in this version.*exwave assets pull/);
      expect([pushed("Art/a"), pushed("Art/b")]).toEqual(["1", undefined]);
      save(ann, "Third");
      await assets(ann, ["pull"], {});
      expect([read(ann, "Art/a"), read(ann, "Art/b")]).toEqual(["1", undefined]);
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("merge");
      expect(s.versions).toHaveLength(3);
      // To bring them back: the version that had them, committed.
      await assets(ann, ["pull", "2"], {});
      save(ann, "Again");
      await assets(ann, ["push"], {});
      expect([pushed("Art/a"), pushed("Art/b")]).toEqual(["2", "b"]);
    });

    it("keeps the person's own work, and what somebody changed since", async () => {
      const ann = await reverted();
      s.put("nexus");
      s.versions.push({ number: 3, files: s.versions[1]!.files.map((f) => (f.path === "Art/b" ? file("Art/b", "nexus") : f)), based_on: 2 });
      write(ann, "Art/c", "mine");
      await assets(ann, ["push"], {});
      expect([pushed("Art/a"), pushed("Art/b"), pushed("Art/c")]).toEqual(["1", "nexus", "mine"]);
    });

    it("also when a pull request is reverted through a merge", async () => {
      const ann = await reverted();
      git(ann.cwd, "reset", "-q", "--hard", "HEAD~1");
      git(ann.cwd, "checkout", "-q", "-b", "undo");
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      git(ann.cwd, "checkout", "-q", "main");
      git(ann.cwd, "merge", "-q", "--no-ff", "--no-edit", "undo");
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).toMatchObject({ lock_history: { version: 1, steps: [{ from: 1, to: 2 }, { from: 2, to: 1 }] } });
      expect([pushed("Art/a"), pushed("Art/b")]).toEqual(["1", undefined]);
    });

    it("a person's deploy does it, a build machine and an earlier version to look at do not", async () => {
      const ann = await reverted();
      const ci = clone();
      ci.env.CI = "true";
      write(ci, "Art/build", "x");
      await assets(ci, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("merge");
      await (await prepareAssetsDeploy(ann, { yes: true })).run();
      expect(said(ann)).toMatch(/so this deploy takes those changes back/);
      expect([s.text("Art/a", s.live!.version!), s.text("Art/build", s.live!.version!)]).toEqual(["1", "x"]);
      save(ann, "Third");
      await assets(ann, ["pull", "1"], {});
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("merge");
    });

    it("pull latest warns, and what it says takes the changes back", async () => {
      await reverted();
      const bob = clone();
      await assets(bob, ["pull", "latest"], {});
      expect(said(bob)).toMatch(/this brings those changes in again.*git restore exwave-assets.lock.*exwave assets push/);
      git(bob.cwd, "restore", LOCK);
      await assets(bob, ["push"], {});
      expect(pushed("Art/a")).toBe("1");
      git(bob.cwd, "restore", LOCK);
      bob.out.errors.length = 0;
      await assets(bob, ["pull", "latest"], {});
      expect(said(bob)).not.toMatch(/went back/);
    });

    it("goes on without a history or without the later version", async () => {
      const ann = await reverted();
      const shallow = context(tempDir());
      git(shallow.cwd, "clone", "-q", "--depth", "1", `file://${origin}`, ".");
      await assets(shallow, ["push"], { force: true }).catch(() => undefined);
      write(shallow, "Art/new", "n");
      await assets(shallow, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("merge");
      s.versions[1]!.number = 99;
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).not.toHaveProperty("merge");
    });
  });

  describe("when both sides of a merge changed the version", () => {
    const save = (ctx: Context, message: string) => git(ctx.cwd, "commit", "-qam", message);
    const push = async (ctx: Context, files: Record<string, string>, message: string) => {
      for (const [path, text] of Object.entries(files)) write(ctx, path, text);
      await assets(ctx, ["push"], {});
      save(ctx, message);
    };
    const names = () => s.versions.at(-1)!.files.map((f) => f.path).filter((f) => !f.endsWith(".meta"));
    /** Ann reverts version 2 while Bob makes version 3 on top of it. Bob then gets a conflict: 3 and 1, from 2. */
    async function revertedAndPushed() {
      const ann = await shared();
      await push(ann, { "Art/bad": "x" }, "Second");
      git(ann.cwd, "push", "-q");
      const bob = clone();
      await assets(bob, ["pull"], {});
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      git(ann.cwd, "push", "-q");
      await push(bob, { "Art/bob": "b" }, "Bob's");
      return bob;
    }

    it.each([["--no-rebase"], ["--rebase"]])("a revert on one side is not lost (git pull %s)", async (how) => {
      const bob = await revertedAndPushed();
      expect(() => git(bob.cwd, "pull", "-q", how)).toThrow();
      await expect(assets(bob, ["pull"], {})).rejects.toThrow(/two versions after a Git conflict.*exwave assets push/);
      await expect(prepareAssetsDeploy(bob, { yes: true })).rejects.toThrow(/exwave assets push/);
      await assets(bob, ["push"], {});
      const { lock_history } = s.posts("/versions").at(-1)!.body as { lock_history: { steps: object[] } };
      expect(lock_history).not.toHaveProperty("version");
      expect(lock_history.steps).toHaveLength(2);
      expect(lock_history.steps).toEqual(expect.arrayContaining([{ from: 2, to: 3 }, { from: 2, to: 1 }]));
      expect([s.versions.at(-1)!.on_branch, names()]).toEqual([false, ["Art/a", "Art/bob"]]);
    });

    it("a revert that a merge brought in without a conflict is not lost", async () => {
      const ann = await shared();
      await push(ann, { "Art/bad": "x" }, "Second");
      git(ann.cwd, "push", "-q");
      const bob = clone();
      await assets(bob, ["pull"], {});
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      git(ann.cwd, "push", "-q");
      write(bob, "code.txt", "1");
      git(bob.cwd, "add", "code.txt");
      save(bob, "Code");
      git(bob.cwd, "pull", "-q", "--no-rebase", "--no-edit");
      await assets(bob, ["push"], {});
      expect(names()).toEqual(["Art/a"]);
    });

    it("a branch that is merged after a revert does not hide it", async () => {
      const ann = await shared();
      await push(ann, { "Art/bad": "x" }, "Second");
      git(ann.cwd, "revert", "--no-edit", "HEAD");
      git(ann.cwd, "checkout", "-q", "-b", "cave");
      await assets(ann, ["pull"], {});
      await push(ann, { "Art/cave": "c" }, "Cave");
      git(ann.cwd, "checkout", "-q", "main");
      git(ann.cwd, "merge", "-q", "cave");
      await assets(ann, ["push"], {});
      expect(names()).toEqual(["Art/a", "Art/cave"]);
    });

    it("two branches that were merged both arrive", async () => {
      const ann = await shared();
      for (const name of ["one", "two"]) {
        git(ann.cwd, "checkout", "-q", "-b", name, "main");
        await assets(ann, ["pull"], {});
        await push(ann, { [`Art/${name}`]: name }, name);
      }
      git(ann.cwd, "checkout", "-q", "main");
      git(ann.cwd, "merge", "-q", "one");
      expect(() => git(ann.cwd, "merge", "-q", "two")).toThrow();
      await assets(ann, ["push"], {});
      expect(names()).toEqual(["Art/a", "Art/one", "Art/two"]);
      expect(readLock(join(ann.cwd, LOCK), P1)).toEqual([s.versions.length]);
    });

    it("a push during a rebase stays on its branch", async () => {
      const ann = await shared();
      git(ann.cwd, "checkout", "-q", "-b", "boss");
      await push(ann, { "Art/boss": "b" }, "Boss");
      git(ann.cwd, "checkout", "-q", "main");
      await assets(ann, ["pull"], {});
      await push(ann, { "Art/main": "m" }, "Main's");
      git(ann.cwd, "checkout", "-q", "boss");
      expect(() => git(ann.cwd, "rebase", "-q", "main")).toThrow();
      await assets(ann, ["push"], {});
      expect(s.posts("/versions").at(-1)!.body).toMatchObject({ branch: "boss", based_on: 3, merge: 2 });
      expect([s.versions.at(-1)!.on_branch, names()]).toEqual([true, ["Art/a", "Art/boss", "Art/main"]]);
    });

    it("pull latest stops when the newest version lacks this project's work", async () => {
      const ann = await shared();
      git(ann.cwd, "checkout", "-q", "-b", "boss");
      await push(ann, { "Art/boss": "b" }, "Boss");
      await expect(assets(ann, ["pull", "latest"], {})).rejects.toThrow(/newest version, 1, does not have the files of version 2.*Merge this branch into main, then run exwave assets push from main first.*exwave assets pull 1/);
      expect(read(ann, "Art/boss")).toBe("b");
      await assets(ann, ["pull", "1"], {});
      expect(read(ann, "Art/boss")).toBeUndefined();
    });
  });

  it("deploy says which branch and commit the version comes from", async () => {
    const ann = await shared();
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ version: 1, branch: "main", commit: git(ann.cwd, "rev-parse", "HEAD").trim(), author: "Ann" });
  });
});
