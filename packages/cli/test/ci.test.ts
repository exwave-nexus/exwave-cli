import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubName } from "../src/ci/repository.js";
import { readWorkflow, type Workflow, workflowText } from "../src/ci/workflow.js";
import { main } from "../src/cli.js";
import { digestOf } from "../src/commands/bundle.js";
import { deployTask } from "../src/commands/tasks.js";
import { apiError, envId, type FakeOrg, fakeNexus, loginFor, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const FILE = ".github/workflows/exwave-space-game.yml";
const studio = (envs: string[] = ["dev"]): FakeOrg => ({
  key: "exn_cli",
  org: { id: "o", slug: "studio", name: "Studio" },
  platforms: [{ id: P1, slug: "space-game", name: "Space Game" }],
  envs: { "space-game": envs },
});

interface Branch {
  environment: string;
  branch: string;
  paused?: boolean;
  last_deploy?: object;
}
const TOML = `game = "space-game"\n[functions]\nfolder = "functions"\n`;
const FN = { "functions/hello/index.ts": "export default {}" };

/** A Git repository with these files, whose origin is on GitHub, and a fake of the connection's API. */
function repo(files: Record<string, string>, opts: { remote?: string; cwd?: string; prompt?: ReturnType<typeof scriptedPrompt>; envs?: string[]; connected?: { repository?: string; branches: Branch[] } } = {}) {
  const top = tempDir("exwave-ci-");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: top, stdio: "pipe" }).toString();
  git("init", "-q", "-b", "main");
  if (opts.remote !== "") git("remote", "add", "origin", opts.remote ?? "git@github.com:my-studio/space-game.git");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    writeFileSync(join(top, path), text);
  }
  git("add", "-A");
  git("commit", "-qm", "Start", "--allow-empty");
  const org = studio(opts.envs);
  const full = (b: Branch) => ({ paused: false, last_deploy: null, ...b, platform_id: b.environment === "production" ? P1 : envId("space-game", b.environment) });
  const state = { connection: opts.connected && { repository: opts.connected.repository ?? "my-studio/space-game", branches: opts.connected.branches.map(full) } };
  const { fetch, calls } = fakeNexus([org], (c) => {
    const [, , , , part, , environment] = new URL(c.url).pathname.split("/");
    if (part !== "github") return undefined;
    const body = c.body as { repository: string; branches: Branch[]; paused?: boolean };
    if (c.method === "PUT") state.connection = { repository: body.repository, branches: body.branches.map(full) };
    if (!state.connection) return apiError(404, "github_not_connected");
    if (c.method === "PATCH") for (const b of state.connection.branches) if (b.environment === environment) b.paused = body.paused!;
    if (c.method === "DELETE") {
      state.connection = undefined;
      return new Response(null, { status: 204 });
    }
    return Response.json({ github: { ...state.connection, connected_at: "2026-12-31T09:00:00Z" } });
  });
  const ctx = testContext({ cwd: join(top, opts.cwd ?? "."), fetch, login: loginFor([org]), prompt: opts.prompt });
  const run = (...args: string[]) => main(["ci", ...args], ctx.cwd, ctx.env, ctx.out, ctx);
  const read = (path = FILE) => readFileSync(join(top, path), "utf8");
  const said = () => [...ctx.out.lines, ...ctx.out.errors].join("\n");
  const follows = () => Object.fromEntries((state.connection?.branches ?? []).map((b) => [b.environment, b.branch]));
  return { top, git, ctx, run, read, said, state, follows, writes: () => calls.filter((c) => c.method !== "GET") };
}
const input = (text: string, key: string) => new RegExp(`^ {6}${key}: (.*)$`, "m").exec(text)?.[1];

describe("exwave ci setup", () => {
  it("asks which branch each environment follows, and writes one workflow file", async () => {
    const prompt = scriptedPrompt([], [true]);
    const r = repo(
      { "apps/backend/exwave.toml": TOML, "apps/backend/package.json": "{}", "apps/backend/functions/hello/index.ts": "", "package.json": "{}", "bun.lock": "" },
      { cwd: "apps/backend", prompt, envs: ["dev", "staging"] },
    );
    r.git("branch", "dev");
    expect(await r.run("setup")).toBe(0);
    expect(prompt.asked).toEqual([
      "Which branch does production follow? (or none)",
      "Which branch does dev follow? (or none)",
      "Which branch does staging follow? (or none)",
      "Which command installs the packages? (in apps/backend)",
      "Which build command must run before the deploy? (in apps/backend)",
      "The next push to main changes production at once: its functions and its files. Go on?",
    ]);
    expect(r.writes().map((c) => [c.method, new URL(c.url).pathname, c.body])).toEqual([
      ["PUT", `/v1/platforms/${P1}/github`, { repository: "my-studio/space-game", branches: [{ environment: "production", branch: "main" }, { environment: "dev", branch: "dev" }] }],
    ]);
    expect(r.read()).toBe(`# Written by: exwave ci setup. Run it again to change an answer.
name: Deploy Space Game
on:
  push:
    branches: ["**"] # Exwave knows which environment follows a branch. For the others, nothing happens
  workflow_dispatch: # also allows a manual start on GitHub
permissions:
  contents: read
  id-token: write # lets GitHub sign a message that says where the deploy comes from
jobs:
  deploy:
    uses: exwave-nexus/deploy/.github/workflows/deploy.yml@v2
    with:
      game: ${P1} # Space Game
      project: apps/backend
      directory: apps/backend
      install: bun install --frozen-lockfile
      build: ""
`);
    expect(r.said()).toMatch(/Everyone who can push to main on my-studio\/space-game can change production/);
    expect(r.said()).toMatch(/Next: commit this file, then push it to main and dev\. A branch without it deploys nothing\./);
  });

  it("changes nothing when the person says no to production", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { prompt: scriptedPrompt([], [false]) });
    expect(await r.run("setup")).toBe(1);
    expect(r.writes()).toEqual([]);
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });

  it("takes the answers as flags", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    expect(await r.run("setup", "--yes", "--branch", "none", "--branch", "dev=develop", "--build", "make all: now")).toBe(0);
    expect(r.follows()).toEqual({ dev: "develop" });
    expect(input(r.read(), "build")).toBe('"make all: now"');
    expect(r.said()).not.toMatch(/production/);
    expect(await r.run("setup", "--yes", "--branch", "main", "--branch", "dev=main")).toBe(2);
    expect(r.said()).toMatch(/production already follows main\. Two environments can't follow the same branch/);
    expect(await r.run("setup", "--yes", "--branch", "qa=main")).toBe(2);
    expect(r.said()).toMatch(/no environment qa\. It has: production, dev/);
    expect(await r.run("setup", "--yes", "--branch", "none", "--branch", "dev=none")).toBe(2);
    expect(r.said()).toMatch(/there is nothing to set up/);
    expect(r.follows()).toEqual({ dev: "develop" });
  });

  it("without a terminal, names the suggestions and saves nothing until --yes", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    expect(await r.run("setup", "--branch", "main")).toBe(2);
    expect(r.said()).toMatch(/Pass --yes to accept these suggestions, or change them: --branch dev=none --build none/);
    expect(await r.run("setup", "--branch", "main", "--branch", "dev=dev", "--build", "none")).toBe(2);
    expect(r.said()).toMatch(/changes production at once.*Pass --yes to agree/);
    expect(r.writes()).toEqual([]);
  });

  it.each([
    ["Bun", { "package.json": "{}", "bun.lock": "" }, "bun install --frozen-lockfile"],
    ["npm", { "package.json": "{}", "package-lock.json": "{}" }, "npm ci"],
    ["pnpm", { "package.json": "{}", "pnpm-lock.yaml": "" }, "pnpm install --frozen-lockfile"],
    ["no package", {}, '""'],
  ])("suggests the install command of %s", async (_name, files, install) => {
    const r = repo({ "exwave.toml": TOML, ...FN, ...files });
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(input(r.read(), "install")).toBe(install);
    expect(input(r.read(), "directory")).toBe(".");
  });

  it("keeps the last answers, and an environment that follows nothing stays so", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { envs: ["dev", "staging"] });
    await r.run("setup", "--yes", "--branch", "release/1.0", "--branch", "dev=dev", "--build", "make");
    writeFileSync(join(r.top, FILE), `${r.read()}      timeout: 30\n`);
    r.git("branch", "staging");
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(r.follows()).toEqual({ production: "release/1.0", dev: "dev" });
    expect([input(r.read(), "build"), input(r.read(), "timeout")]).toEqual(["make", "30"]);
    r.git("add", ".");
    r.git("commit", "-qm", "x");
    r.ctx.out.errors.length = 0;
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(r.said()).toMatch(/is up to date/);
    expect(r.said()).not.toMatch(/Next:/);
  });

  it("replaces the file of the older command, and keeps its commands", async () => {
    const old = `# Written by: exwave functions ci setup. Run it again to change an answer.
name: Deploy the functions of Space Game
jobs:
  deploy:
    uses: exwave-nexus/deploy/.github/workflows/functions.yml@v1
    with:
      game: ${P1} # Space Game
      functions: functions
      directory: .
      install: npm ci
      build: make
`;
    const r = repo({ "exwave.toml": TOML, ...FN, "package.json": "{}", [FILE]: old });
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(r.read()).toContain("deploy.yml@v2");
    expect([input(r.read(), "install"), input(r.read(), "build"), input(r.read(), "functions")]).toEqual(["npm ci", "make", undefined]);
  });

  it("never replaces a file somebody changed, or another repository, without asking", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    await r.run("setup", "--yes");
    const edited = r.read().replace("jobs:", "env:\n  A: b\njobs:");
    writeFileSync(join(r.top, FILE), edited);
    const before = r.writes().length;
    expect(await r.run("setup", "--yes")).toBe(6);
    expect([r.read(), r.writes().length]).toEqual([edited, before]);
    expect(await r.run("setup", "--yes", "--force")).toBe(0);
    expect(r.read()).not.toContain("env:");

    const mine = repo({ "exwave.toml": TOML, ...FN, [FILE]: "name: mine\n" });
    expect(await mine.run("setup", "--yes")).toBe(6);
    expect(mine.read()).toBe("name: mine\n");

    const other = repo({ "exwave.toml": TOML, ...FN }, { connected: { repository: "my-studio/old", branches: [{ environment: "production", branch: "main" }] } });
    expect(await other.run("setup", "--yes")).toBe(6);
    expect(other.said()).toMatch(/connected to another repository, my-studio\/old/);
    expect(other.writes()).toEqual([]);
  });

  it("writes no file when Exwave refuses the connection", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    const real = r.ctx.fetch;
    r.ctx.fetch = (async (url: string, init?: RequestInit) => (init?.method === "PUT" ? apiError(403, "forbidden", "Only owners") : real(url, init))) as typeof fetch;
    expect(await r.run("setup", "--yes")).toBe(4);
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });

  it("needs a GitHub repository and an exwave.toml", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { remote: "https://gitlab.com/a/b.git" });
    expect(await r.run("setup", "--yes")).toBe(2);
    expect(r.said()).toMatch(/no remote on github\.com/);
    expect(await r.run("setup", "--yes", "--repository", "a/b")).toBe(0);
    expect(r.state.connection!.repository).toBe("a/b");
    const below = repo({ "Game/exwave.toml": TOML });
    expect(await below.run("setup", "--yes")).toBe(2);
    expect(below.said()).toMatch(/Run this in the folder of your game's exwave\.toml: Game\./);
    const none = repo({});
    expect(await none.run("setup", "--yes")).toBe(2);
    expect(none.said()).toMatch(/Run exwave init first/);
  });

  it("is about the whole game, whatever environment this folder uses", async () => {
    const r = repo({ "exwave.toml": `${TOML}[envs.dev]\ngame = "other"\n`, ...FN });
    r.ctx.env.EXWAVE_ENV = "dev";
    expect(await r.run("setup", "--yes")).toBe(0);
    expect(input(r.read(), "game")).toBe(`${P1} # Space Game`);
    expect(await r.run("setup", "--yes", "--env", "dev")).toBe(2);
    expect(r.said()).toMatch(/--branch dev=<branch>/);
    expect(await main(["functions", "ci", "setup"], r.ctx.cwd, r.ctx.env, r.ctx.out, r.ctx)).toBe(2);
    expect(r.said()).toMatch(/exwave functions ci is now exwave ci, for functions and files: exwave ci setup/);
  });
});

const BOTH: Branch[] = [
  { environment: "production", branch: "main" },
  { environment: "dev", branch: "dev" },
];

describe("exwave ci status, resume and remove", () => {
  it("shows each environment's branch and last deploy", async () => {
    const run_url = "https://github.com/my-studio/space-game/actions/runs/123";
    const r = repo({ "exwave.toml": TOML }, { connected: { branches: [BOTH[0]!, { ...BOTH[1]!, paused: true, last_deploy: { commit: "a1b2c3d4e5f6a7b8", run_url, deployed_at: new Date().toISOString() } }] } });
    expect(await r.run("status")).toBe(0);
    expect(r.said()).toMatch(/Repository +my-studio\/space-game/);
    expect(r.said()).toMatch(/production +main +on every push +none yet/);
    expect(r.said()).toMatch(/dev +dev +paused since a rollback +a1b2c3d, just now +https:\/\/github\.com\/my-studio\/space-game\/actions\/runs\/123/);
    expect(r.said()).toMatch(/exwave ci resume dev/);
  });

  it("exits with 5 when no repository is connected", async () => {
    const r = repo({ "exwave.toml": TOML });
    for (const args of [["status"], ["resume"], ["remove", "--yes"]]) expect(await r.run(...args)).toBe(5);
    expect(r.said()).toMatch(/Connect one with: exwave ci setup/);
  });

  it("resumes the paused environment only", async () => {
    const r = repo({ "exwave.toml": TOML }, { envs: ["dev", "staging"], connected: { branches: [BOTH[0]!, { ...BOTH[1]!, paused: true }, { environment: "staging", branch: "staging", paused: true }] } });
    const paused = () => r.state.connection!.branches.filter((b) => b.paused).map((b) => b.environment);
    expect(await r.run("resume")).toBe(2);
    expect(r.said()).toMatch(/name one \(dev, staging\)/);
    expect(await r.run("resume", "staging")).toBe(0);
    expect(paused()).toEqual(["dev"]);
    expect(await r.run("resume")).toBe(0);
    expect(paused()).toEqual([]);
    expect(r.said()).toMatch(/Pushes to dev deploy to dev again\nNothing was deployed now/);
    expect(await r.run("resume")).toBe(0);
    expect(r.said()).toMatch(/Nothing is paused/);
  });

  it("removes the connection and the file, after a yes", async () => {
    const r = repo({ "exwave.toml": TOML, ...FN });
    await r.run("setup", "--yes");
    expect(await r.run("remove")).toBe(2);
    expect(existsSync(join(r.top, FILE))).toBe(true);
    expect(await r.run("remove", "--yes")).toBe(0);
    expect(r.state.connection).toBeUndefined();
    expect(existsSync(join(r.top, FILE))).toBe(false);
  });
});

describe("exwave deploy, when an environment follows a branch", () => {
  const bytes = new TextEncoder().encode("eszip");
  const opts = { bundler: async (_c: unknown, name: string) => ({ name, path: "", bytes, digest: digestOf(bytes) }) };
  const setup = (connected: { repository?: string; branches: Branch[] } | undefined, branch: string) => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { connected });
    if (branch !== "main") r.git("checkout", "-qb", branch);
    const sent: string[] = [];
    const fetchImpl = (async (url: string) => (sent.push(url), Response.json({ id: "d", version: 1, digest: digestOf(bytes), active: true }))) as unknown as typeof fetch;
    return { ...r, sent, deploy: (env = "dev", parts: string[] = []) => deployTask(r.ctx, parts, { env }, { ...opts, fetchImpl }) };
  };

  it("stops on another branch, and names the one to merge into", async () => {
    const r = setup({ branches: BOTH }, "boss-fight");
    await expect(r.deploy()).rejects.toThrow("dev follows the branch dev of my-studio/space-game, so nothing was deployed: the next push there would replace it. Merge your work into dev and push.");
    await expect(r.deploy("production")).rejects.toThrow(/production follows the branch main/);
    expect(await main(["functions", "deploy", "--env", "dev"], r.ctx.cwd, r.ctx.env, r.ctx.out, r.ctx)).toBe(6);
    expect(r.sent).toEqual([]);
  });

  it("goes on with that branch, with an environment that follows none, and without a connection", async () => {
    for (const r of [setup({ branches: BOTH }, "dev"), setup({ branches: [BOTH[0]!] }, "boss-fight"), setup(undefined, "boss-fight")]) {
      await r.deploy();
      expect(r.sent.length).toBeGreaterThan(0);
    }
  });

  it("the same branch name in another repository does not count", async () => {
    const r = setup({ repository: "my-studio/other", branches: BOTH }, "dev");
    await expect(r.deploy()).rejects.toThrow(/dev follows the branch dev of my-studio\/other/);
  });

  it("goes on when the key can't read the connection", async () => {
    const r = setup(undefined, "boss-fight");
    const real = r.ctx.fetch;
    r.ctx.fetch = (async (url: string, init?: RequestInit) => (url.endsWith("/github") ? apiError(403, "forbidden") : real(url, init))) as typeof fetch;
    await r.deploy();
    expect(r.sent.length).toBeGreaterThan(0);
  });
});

describe("exwave functions rollback, when an environment follows a branch", () => {
  const rollback = async (paused: boolean, refused = false) => {
    const r = repo({ "exwave.toml": TOML, ...FN }, { connected: { branches: [BOTH[0]!, { ...BOTH[1]!, paused }] } });
    const real = r.ctx.fetch;
    r.ctx.fetch = (async (url: string, init?: RequestInit) => {
      if (refused && url.endsWith("/github")) return apiError(403, "forbidden");
      if (!url.includes("/functions/hello/")) return real(url, init);
      const old = { id: "d1", version: 1, digest: "sha256:a", active: false };
      return Response.json(init?.method === "POST" ? { ...old, id: "d3", version: 3 } : { data: [{ ...old, id: "d2", version: 2, active: true }, old], next_cursor: null });
    }) as typeof fetch;
    expect(await main(["functions", "rollback", "hello", "--env", "dev"], r.ctx.cwd, r.ctx.env, r.ctx.out, r.ctx)).toBe(0);
    expect(r.said()).toMatch(/hello: back to version 1, live as version 3\./);
    return r.said();
  };

  it("says that pushes no longer deploy, and how to start them again", async () => {
    expect(await rollback(true)).toMatch(/Pushes to dev no longer deploy to dev, .*exwave ci resume dev/);
  });

  it("says nothing when deploys go on, or when the key can't read the connection", async () => {
    expect(await rollback(false)).not.toMatch(/ci resume/);
    expect(await rollback(true, true)).not.toMatch(/ci resume/);
  });
});

describe("the workflow file", () => {
  it("reads back any answer it wrote", () => {
    const w: Workflow = { gameName: 'Rock "n" Roll: #1', gameId: P1, project: "my app", directory: "apps/my app", install: "true", build: 'echo "a: b" # c', runner: "ubuntu-latest", timeout: "10" };
    const text = workflowText(w);
    expect(readWorkflow(text)).toEqual({ workflow: w, changed: false });
    expect(readWorkflow(text.replace(/\n/g, "\r\n")).changed).toBe(false);
    expect(text).toContain('install: "true"');
  });

  it("knows GitHub remotes", () => {
    for (const url of ["git@github.com:a/b.c.git", "https://github.com/a/b.c", "https://x:y@github.com/a/b.c.git", "ssh://git@github.com/a/b.c.git", "ssh://git@ssh.github.com:443/a/b.c.git"]) expect(githubName(url)).toBe("a/b.c");
    for (const url of ["https://gitlab.com/a/b", "https://github.com.evil.test/a/b", "/srv/github.com/a/b", ""]) expect(githubName(url)).toBeUndefined();
  });
});
