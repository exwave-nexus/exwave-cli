import { execFileSync } from "node:child_process";

/** What a git command prints, or undefined when it fails (or Git is missing). */
export function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return undefined;
  }
}

export interface GitVersion {
  /** The latest tag, plus commits since and the commit when it is not exactly there: "v1.4", "v1.4-3-gabc1234". */
  name: string;
  /** Files changed since the last commit. */
  dirty: boolean;
}

/** What `git describe --tags` calls this commit (the short commit without a tag), or undefined outside Git. */
export function gitDescribe(cwd: string): GitVersion | undefined {
  const name = git(cwd, ["describe", "--tags", "--always"]);
  if (!name) return undefined;
  return { name, dirty: Boolean(git(cwd, ["status", "--porcelain"])) };
}
