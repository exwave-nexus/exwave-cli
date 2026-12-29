import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLock } from "../src/assets/lock.js";
import { assets, prepareAssetsDeploy } from "../src/commands/assets.js";
import type { Context } from "../src/context.js";
import { FakeAssets } from "./assets-fake.js";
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
    expect(read(ann, LOCK)).toMatch(new RegExp(`^# .*\ngame = "${P1}"\nversion = 1\n$`));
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
    expect([read(bob, "Art/a"), readLock(join(bob.cwd, LOCK))]).toEqual(["2", { game: P1, version: 2 }]);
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
    expect([read(bob, "Art/ann"), read(bob, "Art/bob"), readLock(join(bob.cwd, LOCK))]).toEqual(["ann", "bob", { game: P1, version: 3 }]);
    expect(read(bob, LOCK)).not.toMatch(/<<<<<<</);
  });

  it("ignores a list of files that an older CLI wrote, and another game's version", async () => {
    const ann = await shared();
    write(ann, LOCK, `# Exwave assets\n${"a".repeat(64)} 1 Art/x\n`);
    await assets(ann, ["pull"], {});
    expect(readLock(join(ann.cwd, LOCK))).toEqual({ game: P1, version: 1 });
    write(ann, LOCK, `game = "other"\nversion = 9\n`);
    await assets(ann, ["pull"], {});
    expect(readLock(join(ann.cwd, LOCK))).toEqual({ game: P1, version: 1 });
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

  it("deploy says which branch and commit the version comes from", async () => {
    const ann = await shared();
    await (await prepareAssetsDeploy(ann, { yes: true })).run();
    expect(s.posts("/deployments")[0]!.body).toMatchObject({ version: 1, branch: "main", commit: git(ann.cwd, "rev-parse", "HEAD").trim(), author: "Ann" });
  });
});
