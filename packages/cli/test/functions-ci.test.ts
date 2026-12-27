import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubName } from "../src/ci/repository.js";
import { readWorkflow, type Workflow, workflowText } from "../src/ci/workflow.js";
import { main } from "../src/cli.js";
import { digestOf } from "../src/commands/bundle.js";
import { deployTask } from "../src/commands/tasks.js";
import { apiError, type FakeOrg, fakeNexus, loginFor, P1, P2, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const FILE = ".github/workflows/exwave-space-game.yml";
const studio: FakeOrg = {
  key: "exn_cli",
  org: { id: "o", slug: "studio", name: "Studio" },
  platforms: [
    { id: P1, slug: "space-game", name: "Space Game" },
    { id: P2, slug: "space-game-dev", name: "Space Game Dev" },
  ],
};

type Rule = { repository: string; branch: string; functions_folder: string; paused: boolean; last_deploy: unknown; created_at: string };

/** A Git repository with these files, whose origin is on GitHub, and a fake of the rule's API. */
function repo(files: Record<string, string>, opts: { remote?: string; cwd?: string; prompt?: ReturnType<typeof scriptedPrompt>; rule?: Partial<Rule>; org?: FakeOrg } = {}) {
  const top = tempDir("exwave-ci-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: top, stdio: "pipe" }).toString();
  git("init", "-q", "-b", "main");
  if (opts.remote !== "") git("remote", "add", "origin", opts.remote ?? "git@github.com:my-studio/space-game.git");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    writeFileSync(join(top, path), text);
  }
  const base: Rule = { repository: "my-studio/space-game", branch: "main", functions_folder: "functions", paused: false, last_deploy: null, created_at: "2026-12-27T09:00:00Z" };
  const state: { rule: Rule | undefined } = { rule: opts.rule ? { ...base, ...opts.rule } : undefined };
  const { fetch, calls } = fakeNexus([opts.org ?? studio], (c) => {
    if (!new URL(c.url).pathname.endsWith("/functions/github-connection")) return undefined;
    if (c.method === "PUT") state.rule = { ...(state.rule ?? base), ...(c.body as Partial<Rule>) };
    if (!state.rule) return apiError(404, "github_not_connected");
    if (c.method === "PATCH") state.rule.paused = (c.body as Rule).paused;
    if (c.method === "DELETE") {
      state.rule = undefined;
      return new Response(null, { status: 204 });
    }
    return Response.json(state.rule);
  });
  const ctx = testContext({ cwd: join(top, opts.cwd ?? "."), fetch, login: loginFor([opts.org ?? studio]), prompt: opts.prompt });
  const run = (...args: string[]) => main(["functions", "ci", ...args], ctx.cwd, ctx.env, ctx.out, ctx);
  const read = (path = FILE) => readFileSync(join(top, path), "utf8");
  const said = () => [...ctx.out.lines, ...ctx.out.errors].join("\n");
  return { top, git, ctx, run, read, said, state, writes: () => calls.filter((c) => c.method !== "GET") };
}

const TOML = `game = "space-game"\n[functions]\nfolder = "functions"\n`;
const FN = { "functions/hello/index.ts": "export default {}" };
const paths = (text: string) => [...text.matchAll(/^ {6}- (.*)$/gm)].map((m) => m[1]);
const input = (text: string, key: string) => new RegExp(`^ {6}${key}: (.*)$`, "m").exec(text)?.[1];

describe("exwave functions ci setup", () => {
  it("asks the questions of a monorepo, with suggestions, and writes the workflow file", async () => {
    const prompt = scriptedPrompt([], [], ["", "", "", "", "", "packages/shared"].map((t) => t || (undefined as unknown as string)));
    const r = repo(
      {
        "apps/backend/exwave.toml": TOML,
        "apps/backend/package.json": "{}",
        "apps/backend/functions/hello/index.ts": "",
        "packages/shared/index.ts": "",
        "package.json": "{}",
        "bun.lock": "",
      },
      { cwd: "apps/backend", prompt },
    );
    expect(await r.run("setup")).toBe(0);
    expect(prompt.asked).toEqual([
      "Which branch deploys the functions?",
      "Where are the functions?",
      "In which folder must the commands run?",
      "Which command installs the packages?",
      "Which build command must run before the deploy?",
      "Do the functions use code from other folders?",
    ]);
    expect(r.writes().map((c) => [c.method, new URL(c.url).pathname, c.body])).toEqual([
      ["PUT", `/v1/platforms/${P1}/functions/github-connection`, { repository: "my-studio/space-game", branch: "main", functions_folder: "apps/backend/functions" }],
    ]);
    expect(r.read()).toBe(`# Written by: exwave functions ci setup. Run it again to change an answer.
name: Deploy the functions of Space Game
on:
  push:
    branches: ["main"]
    paths: # GitHub starts the workflow only when these files change
      - apps/backend/functions/**
      - apps/backend/package.json
      - bun.lock
      - packages/shared/**
      - ${FILE}
  workflow_dispatch: # also allows a manual start on GitHub
permissions:
  contents: read
  id-token: write # lets GitHub sign a message that says where the deploy comes from
jobs:
  deploy:
    uses: exwave-nexus/deploy/.github/workflows/functions.yml@v1
    with:
      game: ${P1} # Space Game
      functions: apps/backend/functions
      directory: apps/backend
      install: bun install --frozen-lockfile
      build: ""
`);
    expect(r.said()).toMatch(/Every person who can push to main on my-studio\/space-game can change the functions of Space Game/);
    expect(r.said()).toMatch(/Next: commit this file on the branch main, then push\./);
  });

  it.each([
    ["Bun", { "package.json": "{}", "bun.lock": "" }, "bun install --frozen-lockfile", "bun.lock"],
    ["npm", { "package.json": "{}", "package-lock.json": "{}" }, "npm ci", "package-lock.json"],
    ["pnpm", { "package.json": "{}", "pnpm-lock.yaml": "" }, "pnpm install --frozen-lockfile", "pnpm-lock.yaml"],
  ])("suggests the install command of %s in a simple repository", async (_name, files, install, lock) => {
    const r = repo({ "exwave.toml": TOML, ...FN, ...files });
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(input(r.read(), "install")).toBe(install);
    expect(input(r.read(), "directory")).toBe(".");
    expect(paths(r.read())).toEqual(["functions/**", "package.json", lock, FILE]);
  });

  it("installs nothing without a package.json, and finds the functions folder without exwave.toml", async () => {
    const r = repo({ "server/functions/hello/index.ts": "", "server/deno.json": "{}" });
    expect(await r.run("setup", "--yes", "--game", "space-game")).toBe(0);
    expect(input(r.read(), "functions")).toBe("server/functions");
    expect(input(r.read(), "install")).toBe('""');
    expect(paths(r.read())).toEqual(["server/functions/**", "server/deno.json", FILE]);
  });

  it("asks which game when nothing names one", async () => {
    const prompt = scriptedPrompt([1]);
    const r = repo(FN, { prompt });
    expect(await r.run("setup")).toBe(0);
    expect(prompt.asked[0]).toBe("Which game? Space Game | Space Game Dev");
    expect(r.read(".github/workflows/exwave-space-game-dev.yml")).toContain(`game: ${P2} # Space Game Dev`);
  });

  it("takes a second game on another branch", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    await r.run("setup", "--yes");
    expect(await r.run("setup", "--yes", "--branch", "dev", "--game", "space-game-dev")).toBe(0);
    expect(r.read()).toContain('branches: ["main"]');
    expect(r.read(".github/workflows/exwave-space-game-dev.yml")).toContain('branches: ["dev"]');
  });

  it("without a terminal, names the suggestions and saves nothing until --yes", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    expect(await r.run("setup", "--branch", "main")).toBe(2);
    expect(r.said()).toMatch(/Pass --yes to accept these suggestions, or change them: --folder functions --directory \. --install none --build none --shared none/);
    expect(r.writes()).toEqual([]);
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });

  it("keeps the last answers as suggestions, and the inputs a developer added", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN, "lib/a.ts": "" });
    await r.run("setup", "--yes", "--build", "make all: now", "--shared", "lib");
    writeFileSync(join(r.top, FILE), `${r.read()}      timeout: 15\n`);
    expect(await r.run("setup", "--yes", "--branch", "release/1.0")).toBe(0);
    expect(r.read()).toContain('branches: ["release/1.0"]');
    expect(input(r.read(), "build")).toBe('"make all: now"');
    expect(input(r.read(), "timeout")).toBe("15");
    expect(paths(r.read())).toContain("lib/**");
  });

  it("never replaces a file the developer changed without asking", async () => {
    const prompt = scriptedPrompt([], [false, true]);
    const r = repo({ "exwave.toml": TOML, ...FN }, { prompt });
    await r.run("setup");
    const edited = r.read().replace("      - functions/**", "      - functions/**\n      - data/levels.json");
    writeFileSync(join(r.top, FILE), edited);
    const before = r.writes().length;
    expect(await r.run("setup", "--yes", "--branch", "dev")).toBe(6);
    expect(await r.run("setup", "--branch", "dev")).toBe(1); // answers no
    expect(r.read()).toBe(edited);
    expect(r.writes()).toHaveLength(before);
    expect(await r.run("setup", "--branch", "dev")).toBe(0); // answers yes
    expect(r.read()).toContain('branches: ["dev"]');
  });

  it("does not take over another file with the same name", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN, [FILE]: "name: mine\n" });
    expect(await r.run("setup", "--yes")).toBe(6);
    expect(r.read()).toBe("name: mine\n");
    expect(await r.run("setup", "--yes", "--force")).toBe(0);
    expect(r.read()).toContain(P1);
  });

  it("asks before it replaces the rule of another repository", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { rule: { repository: "my-studio/old" } });
    expect(await r.run("setup", "--yes")).toBe(6);
    expect(r.said()).toMatch(/accepts deploys from another repository, my-studio\/old/);
    expect(r.state.rule!.repository).toBe("my-studio/old");
  });

  it("says when the game is still paused, and that a second run changes nothing", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { rule: { paused: true } });
    await r.run("setup", "--yes");
    expect(r.said()).toMatch(/paused since a rollback/);
    r.git("add", ".");
    r.git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x");
    r.ctx.out.errors.length = 0;
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(r.said()).toMatch(/is up to date/);
    expect(r.said()).not.toMatch(/Next:/);
  });

  it("writes no file when Exwave refuses the rule", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    const real = r.ctx.fetch;
    r.ctx.fetch = (async (url: string, init?: RequestInit) => (init?.method === "PUT" ? apiError(403, "permission_denied") : real(url, init))) as typeof fetch;
    expect(await r.run("setup", "--yes")).toBe(4);
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });

  it("needs a GitHub repository and existing folders", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { remote: "https://gitlab.com/a/b.git" });
    expect(await r.run("setup", "--yes")).toBe(2);
    expect(r.said()).toMatch(/no remote on github\.com/);
    expect(await r.run("setup", "--yes", "--repository", "a/b", "--folder", "../x")).toBe(2);
    expect(r.said()).toMatch(/There is no folder "\.\.\/x"/);
    expect(await r.run("setup", "--yes", "--repository", "a/b")).toBe(0);
    expect(r.state.rule!.repository).toBe("a/b");
  });
});

describe("exwave functions ci status, resume and remove", () => {
  it("shows the rule and the last deploy", async () => {
    const run_url = "https://github.com/my-studio/space-game/actions/runs/123";
    const r = repo({ "exwave.toml": TOML, ...FN }, { rule: { paused: true, last_deploy: { commit: "a1b2c3d4e5f6a7b8", run_url, created_at: new Date().toISOString() } } });
    expect(await r.run("status")).toBe(0);
    expect(r.said()).toMatch(/Repository +my-studio\/space-game/);
    expect(r.said()).toMatch(/Last deploy +a1b2c3d4e5f6, just now/);
    expect(r.said()).toContain(run_url);
    expect(r.said()).toMatch(/exwave functions ci resume/);
  });

  it("exits with 5 when there is no rule", async () => {
    const r = repo({ "exwave.toml": TOML });
    expect(await r.run("status")).toBe(5);
    expect(await r.run("resume")).toBe(5);
    expect(await r.run("remove", "--yes")).toBe(5);
    expect(r.said()).toMatch(/exwave functions ci setup/);
  });

  it("resumes, and says that the next push deploys", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { rule: { paused: true } });
    await r.run("setup", "--yes");
    expect(await r.run("resume")).toBe(0);
    expect(r.state.rule!.paused).toBe(false);
    expect(r.said()).toContain("The next push deploys. To deploy now, start the workflow on GitHub.");
    expect(r.said()).toContain("https://github.com/my-studio/space-game/actions/workflows/exwave-space-game.yml");
  });

  it("removes the rule and the file, after a yes", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    await r.run("setup", "--yes");
    expect(await r.run("remove")).toBe(2);
    expect(existsSync(join(r.top, FILE))).toBe(true);
    expect(await r.run("remove", "--yes")).toBe(0);
    expect(r.state.rule).toBeUndefined();
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });
});

describe("the hint after exwave deploy", () => {
  const bytes = new TextEncoder().encode("eszip");
  const opts = {
    bundler: async (_c: unknown, name: string) => ({ name, path: "", bytes, digest: digestOf(bytes) }),
    fetchImpl: (async () => Response.json({ id: "d", version: 1, digest: digestOf(bytes), active: true })) as unknown as typeof fetch,
  };
  const HINT = "Deploy functions on every push: exwave functions ci setup";

  it("prints in a GitHub repository without a rule only", async () => {
    const none = repo({ "exwave.toml": TOML, ...FN });
    await deployTask(none.ctx, [], {}, opts);
    expect(none.ctx.out.errors.at(-1)).toBe(HINT);
    for (const r of [repo({ "exwave.toml": TOML, ...FN }, { rule: {} }), repo({ "exwave.toml": TOML, ...FN }, { remote: "" })]) {
      await deployTask(r.ctx, [], {}, opts);
      expect(r.said()).not.toContain(HINT);
    }
  });

  it("stays quiet when the rule cannot be read", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    const real = r.ctx.fetch;
    r.ctx.fetch = (async (url: string, init?: RequestInit) => (url.endsWith("/github-connection") ? apiError(404, "not_found") : real(url, init))) as typeof fetch;
    await deployTask(r.ctx, [], {}, opts);
    expect(r.said()).not.toContain(HINT);
  });
});

describe("the workflow file", () => {
  it("reads back any answer it wrote", () => {
    const w: Workflow = {
      gameName: 'Rock "n" Roll: #1',
      gameId: P1,
      branch: "feature/[a]+b",
      files: ["apps/my app/package.json"],
      functions: ".",
      shared: ["libs/[slug]"],
      directory: "apps/my app",
      install: "true",
      build: 'echo "a: b" # c',
      runner: "ubuntu-latest",
      timeout: "10",
    };
    const text = workflowText(w, FILE);
    expect(readWorkflow(text, FILE)).toEqual({ workflow: w, changed: false });
    expect(readWorkflow(text.replace(/\n/g, "\r\n"), FILE).changed).toBe(false);
    expect(text).toContain('install: "true"');
  });

  it("knows GitHub remotes", () => {
    for (const url of ["git@github.com:a/b.c.git", "https://github.com/a/b.c", "https://x:y@github.com/a/b.c.git", "ssh://git@github.com/a/b.c.git", "ssh://git@ssh.github.com:443/a/b.c.git"]) expect(githubName(url)).toBe("a/b.c");
    for (const url of ["https://gitlab.com/a/b", "https://github.com.evil.test/a/b", "/srv/github.com/a/b", ""]) expect(githubName(url)).toBeUndefined();
  });
});
