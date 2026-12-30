import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { PROJECT_FILE } from "../config.js";
import { CliError } from "../errors.js";
import type { AssetsProject } from "./project.js";
import type { Origin } from "./store.js";

/** Git for one project. Paths are relative to `root`, which may be below the repository's top. */
export class Repo {
  private constructor(
    readonly root: string,
    readonly top: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** The repository `root` is in, or undefined without Git. */
  static open(root: string, env: NodeJS.ProcessEnv, cwd = root): Repo | undefined {
    // Git runs hooks with its own variables, some relative to where it runs them. The
    // index matters (a commit of some files only has its own); the rest is found again.
    const { GIT_DIR, GIT_WORK_TREE, GIT_PREFIX, ...rest } = env;
    if (rest.GIT_INDEX_FILE) rest.GIT_INDEX_FILE = resolve(cwd, rest.GIT_INDEX_FILE);
    const repo = new Repo(root, root, rest);
    const top = repo.try(["rev-parse", "--show-toplevel"]);
    return top ? new Repo(root, resolve(top), rest) : undefined;
  }

  run(args: string[], input?: string): string {
    try {
      return execFileSync("git", args, { cwd: this.root, env: this.env, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 1024 ** 3 }).toString();
    } catch (e) {
      const why = (e as { stderr?: Buffer }).stderr?.toString().trim() || (e as Error).message;
      throw new CliError(`git ${args.find((a) => !a.startsWith("-"))} failed: ${why}`);
    }
  }

  try(args: string[]): string | undefined {
    try {
      return this.run(args).trim();
    } catch {
      return undefined;
    }
  }

  /** Where the project is in the repository: "" at the top, else "Game/". */
  get prefix(): string {
    return this.run(["rev-parse", "--show-prefix"]).trim();
  }

  /** The path Git knows a file by, from the repository's top. */
  private name(file: string): string {
    return `${this.prefix}${relative(this.root, file).replaceAll("\\", "/")}`;
  }

  branch(): string | undefined {
    const branch = this.try(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch) return branch;
    // During a rebase, HEAD is a commit: Git keeps the branch's name in a file.
    for (const name of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
      const file = this.try(["rev-parse", "--git-path", name]);
      if (!file || !existsSync(resolve(this.root, file))) continue;
      const ref = readFileSync(resolve(this.root, file), "utf8").trim();
      if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
    }
    return undefined;
  }

  /** The branch that work is merged into: the repository's default one, or undefined when Git can't tell. */
  mainBranch(): string | undefined {
    const known = this.try(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "");
    if (known) return known;
    const current = this.branch();
    const found = ["main", "master"].filter((m) => m === current || this.refsOf(m).some((ref) => this.try(["rev-parse", "--verify", "--quiet", ref]) !== undefined));
    return found.length === 1 ? found[0] : undefined;
  }
  private refsOf(branch: string): string[] {
    return [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
  }

  /**
   * Is this work outside the main branch? When Git can't tell which one that is, no branch
   * is, as without Git. Build machines often have a commit without a branch: it is main's
   * only when main has it, which a pull request's is not.
   */
  apartFromMain(): boolean {
    const main = this.mainBranch();
    const branch = this.branch();
    if (branch !== undefined) return main !== undefined && branch !== main;
    return !main || !this.refsOf(main).some((ref) => this.try(["merge-base", "--is-ancestor", "HEAD", ref]) !== undefined);
  }

  /** The name that this person's commits get. */
  user(): string | undefined {
    return this.env.GIT_AUTHOR_NAME || this.try(["config", "user.name"]) || undefined;
  }

  /** The object of a file in a commit. */
  blob(at: string, file: string): string | undefined {
    return this.try(["rev-parse", "--verify", "--quiet", `${at}:${this.name(file)}`]) || undefined;
  }
  /** What a file said before and after each of its last 100 changes, the oldest first. Merges don't count: they repeat a side's. */
  changes(file: string): (string | undefined)[][] {
    const log = this.try(["log", "--topo-order", "--full-history", "--no-merges", "--no-renames", "-n", "100", "--raw", "--no-abbrev", "--format=", "--", relative(this.root, file)]);
    const lines = log?.split("\n").filter((l) => l.startsWith(":")) ?? [];
    return this.texts(lines.reverse().map((l) => l.split(" ").slice(2, 4)));
  }

  /** During a conflict: what the file said where both sides started, on this side and on the other one. */
  stages(file: string): (string | undefined)[] {
    const entries = this.try(["ls-files", "--unmerged", "--", relative(this.root, file)])?.split("\n") ?? [];
    const at = (stage: string) => entries.map((e) => e.split(/\s/)).find((e) => e[2] === stage)?.[1] ?? "";
    return this.texts([[at("1"), at("2"), at("3")]])[0]!;
  }

  private texts(objects: string[][]): (string | undefined)[][] {
    const wanted = [...new Set(objects.flat())].filter((o) => /[1-9a-f]/.test(o));
    if (wanted.length === 0) return objects.map((group) => group.map(() => undefined));
    const parts = this.run(["cat-file", "--batch=@@%(objectname)"], `${wanted.join("\n")}\n`).split(/^@@([0-9a-f]+)$/m);
    const known = new Map(parts.flatMap((p, i) => (i % 2 === 1 ? [[p, parts[i + 1]!] as const] : [])));
    return objects.map((group) => group.map((o) => known.get(o)));
  }

  /** The commit's words for a version. */
  origin(commit: string): Origin {
    const [author, ...message] = this.run(["show", "--no-patch", "--format=%an%n%s", commit]).trimEnd().split("\n");
    return { commit, author, message: message.join(" ").slice(0, 500) };
  }

  /** HEAD, when these files are the same there as on this disk. */
  committed(files: string[]): string | undefined {
    const head = this.try(["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (!head) return undefined;
    if (files.some((f) => !this.blob(head, f))) return undefined;
    return this.try(["diff", "--quiet", "HEAD", "--", ...files.map((f) => relative(this.root, f))]) === undefined ? undefined : head;
  }

  /** Files Git tracks below a folder. */
  tracked(folder: string): string[] {
    return this.run(["--literal-pathspecs", "ls-files", "-z", "--", folder || "."]).split("\0").filter(Boolean);
  }
  untrack(files: string[]): void {
    this.run(["--literal-pathspecs", "rm", "--cached", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"], files.join("\0"));
  }

  /** Does Git leave out everything in this folder? */
  ignores(folder: string): boolean {
    return this.try(["check-ignore", "--quiet", "--", `${folder}/exwave-check`]) !== undefined;
  }
}

const START = "# exwave assets: these folders are in Exwave";
const END = "# exwave assets: end";

/** Keeps the assets folders out of Git, in a block of its own at the end of .gitignore. */
export function writeGitignore(root: string, folders: string[]): boolean {
  const file = join(root, ".gitignore");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const lines = before.split(/\r?\n/);
  const [from, to] = [lines.indexOf(START), lines.indexOf(END)];
  const rest = from >= 0 && to > from ? [...lines.slice(0, from), ...lines.slice(to + 1)] : lines;
  while (rest.at(-1) === "") rest.pop();
  const block = [START, ...folders.map((f) => `/${f.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}/`), END];
  const after = [...rest, ...(rest.length > 0 ? [""] : []), ...block, ""].join(eol);
  if (after === before) return false;
  writeFileSync(file, after);
  return true;
}

/**
 * Where a version comes from. A build is made from its commit. A person pushes before they
 * commit, so the last commit is about something else, maybe by somebody else: only the
 * branch and their own name count then.
 */
export function originOf(p: AssetsProject, repo: Repo | undefined, env: NodeJS.ProcessEnv): Origin {
  if (!repo) return {};
  const branch = repo.branch();
  if (!env.CI) return { branch, author: repo.user() };
  const commit = settingsCommit(p, repo);
  return { branch, ...(commit ? repo.origin(commit) : {}) };
}

/** The commit that has exwave.toml as it is here: the one whose tags and access rules go live. */
export function settingsCommit(p: AssetsProject, repo: Repo | undefined): string | undefined {
  return repo?.committed([join(p.root, PROJECT_FILE)]);
}
