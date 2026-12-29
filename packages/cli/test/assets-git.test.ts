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
    await expect(assets(ann, ["pull"], {})).rejects.toThrow(/two versions after a Git merge, 3 and 2\. Join them with: exwave assets push/);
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

  it("deploy says which branch and commit the version comes from", async () => {
    const ann = await shared();
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ version: 1, branch: "main", commit: git(ann.cwd, "rev-parse", "HEAD").trim(), author: "Ann" });
  });
});
