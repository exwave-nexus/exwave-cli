import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ciDeploy, ciStart } from "../src/ci/run.js";
import { main } from "../src/cli.js";
import { assets } from "../src/commands/assets.js";
import { type Bundle, digestOf } from "../src/commands/bundle.js";
import type { SettingsReport } from "../src/commands/settings.js";
import { FakeAssets, file, sha } from "./assets-fake.js";
import { apiError, type Call, envId, P1, tempDir, testContext } from "./helpers.js";

const DEV = envId("space-game", "dev");
const TOML = 'game = "space-game"\n[functions]\nfolder = "functions"\n[assets]\nfolders = ["Art"]\n[envs.dev]\ngame = "another-game"\n';
const pointer = (text: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha(text)}\nsize ${Buffer.byteLength(text)}\n`;
const lock = (version: number) => `game = "space-game"\nversion = ${version}\n`;

let s: FakeAssets;
beforeEach(async () => {
  s = await FakeAssets.start();
});
afterEach(() => s.stop());

/** A job on GitHub in this folder. Its services write what they did to `log`, in order. */
function job(files: Record<string, string>, opts: { follows?: boolean; settings?: (Partial<SettingsReport> | Response)[]; refuse?: (part: string) => Response | undefined; failBuild?: boolean } = {}) {
  const cwd = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const [output, summary] = [join(cwd, "output"), join(cwd, "summary.md")];
  const env = {
    PATH: process.env.PATH,
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REF_NAME: "dev",
    GITHUB_SHA: "0123456789abcdef",
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.test/request",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token",
    // For something else in the job: never used here.
    EXWAVE_API_KEY: "exn_other",
  };
  const log: string[] = [];
  const auth = new Set<string>();
  const sent: unknown[] = [];
  const queries: string[] = [];
  const fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "token.test") return Response.json({ value: "jwt" });
    const c: Pick<Call, "method"> = { method: init?.method ?? "GET" };
    if (url.hostname === "storage.test") return s.fetch(input, init);
    auth.add(new Headers(init?.headers).get("authorization")!);
    const [, , , platform, area, ...rest] = url.pathname.split("/");
    if (area === "github") {
      expect(platform).toBe(P1);
      log.push(rest[1]!);
      const refused = opts.refuse?.(rest[1]!);
      if (refused) return refused;
      if (rest[1] === "settings") {
        sent.push(JSON.parse(String(init?.body)));
        queries.push(url.search);
        const next = opts.settings?.shift() ?? {};
        return next instanceof Response ? next : Response.json({ changes: [], notices: [], failures: [], waiting_for: null, ...next });
      }
      if (rest[1] === "finish") return new Response(null, { status: 204 });
      return Response.json({ environment: opts.follows === false ? null : { name: "dev", platform_id: DEV }, followed_branches: ["main", "dev"] });
    }
    // Whatever [envs.dev] says, the target is the one that Exwave named.
    expect(platform).toBe(DEV);
    if (area === "functions") {
      if (c.method === "GET") return Response.json({ data: [], next_cursor: null });
      log.push(`function ${rest[0]}`);
      return Response.json({ id: "d", version: 1, active: true }, { status: 201 });
    }
    if (url.pathname.endsWith("/deployments/preview")) log.push("compare files");
    if (url.pathname.endsWith("/assets/deployments")) log.push("files");
    return s.fetch(input, init);
  }) as typeof globalThis.fetch;
  const ctx = testContext({ cwd, env, fetch });
  const bundler = async (_c: unknown, name: string): Promise<Bundle> => {
    log.push("build");
    if (opts.failBuild) throw new Error("syntax error");
    const bytes = new TextEncoder().encode(name);
    return { name, path: "", bytes, digest: digestOf(bytes) };
  };
  return { ctx, log, auth, sent, queries, output: () => readFileSync(output, "utf8"), summary: () => readFileSync(summary, "utf8"), said: () => ctx.out.errors.join("\n"), deploy: () => ciDeploy(ctx, P1, { bundler }) };
}

/** Version 1 has Art/hero and Art/map; it is in Exwave, not live anywhere. */
function versionOne() {
  for (const text of ["hero", "map"]) s.put(text);
  s.versions.push({ number: 1, files: [file("Art/hero", "hero"), file("Art/map", "map")] });
}
const FILES = { "exwave.toml": TOML, "functions/hello/index.ts": "export default 1;" };

describe("exwave ci start", () => {
  it("names the environment for the next steps", async () => {
    const j = job({});
    await ciStart(j.ctx, P1);
    expect(j.output()).toBe("environment=dev\n");
  });

  it("ends green when no environment follows the branch", async () => {
    const j = job({}, { follows: false });
    await ciStart(j.ctx, P1);
    expect(j.output()).toBe("environment=\n");
    expect(j.said()).toBe("::notice title=Exwave::No environment follows dev, so nothing was deployed. Followed: main, dev.");
    expect(j.summary()).toMatch(/No environment follows dev/);
  });

  it("fails when Exwave refuses the run, and tries again when it is not there", async () => {
    const paused = job({}, { refuse: () => apiError(409, "github_deploys_paused") });
    await expect(ciStart(paused.ctx, P1)).rejects.toThrow(/github_deploys_paused/);
    let left = 2;
    const away = job({}, { refuse: () => (left-- > 0 ? apiError(503, "unavailable") : undefined) });
    await ciStart(away.ctx, P1);
    expect(away.log).toEqual(["start", "start", "start"]);
  });

  it("shows the reason on the page of the run", async () => {
    const j = job({}, { refuse: () => apiError(409, "github_deploys_paused") });
    expect(await main(["ci", "start", "--game", P1], j.ctx.cwd, j.ctx.env, j.ctx.out, j.ctx)).toBe(6);
    expect(j.said()).toMatch(/^::error title=Exwave::.*409 github_deploys_paused/m);
  });

  it("works on GitHub only, with the game's ID", async () => {
    const j = job({});
    await expect(ciStart(j.ctx, "space-game")).rejects.toThrow(/takes the game's ID/);
    delete j.ctx.env.GITHUB_ACTIONS;
    for (const command of ["start", "deploy"]) expect(await main(["ci", command, "--game", P1], j.ctx.cwd, j.ctx.env, j.ctx.out, j.ctx)).toBe(2);
    expect(j.said()).toMatch(/for the workflow on GitHub/);
  });
});

describe("exwave ci deploy", () => {
  it("compares and builds everything first, then changes functions and files", async () => {
    versionOne();
    const j = job({ ...FILES, "exwave-assets.lock": lock(1) });
    await j.deploy();
    expect(j.log).toEqual(["start", "compare files", "build", "settings", "function hello", "files", "finish"]);
    expect(s.live).toMatchObject({ version: 1, commit_version: 1 });
    expect([...j.auth]).toEqual(["Bearer jwt"]);
    expect(j.summary()).toMatch(/## Deploy to dev[\s\S]*hello[\s\S]*### Files\n\nVersion 1 is live\./);
  });

  it("changes nothing when a build or the comparison fails", async () => {
    versionOne();
    const build = job({ ...FILES, "exwave-assets.lock": lock(1) }, { failBuild: true });
    await expect(build.deploy()).rejects.toThrow("syntax error");
    expect(build.log).toEqual(["start", "compare files", "build"]);
    s.undoes = [{ kind: "access", tag: "art", files: 1, examples: [], message: "Opens Art/hero again" }];
    const undoes = job({ ...FILES, "exwave-assets.lock": lock(1) });
    await expect(undoes.deploy()).rejects.toThrow(/run exwave deploy assets --undo-changes on your computer, on this branch/);
    expect(undoes.log).toEqual(["start", "compare files"]);
    expect(s.live).toBeUndefined();
  });

  it("deploys a project with functions only, and stops with neither", async () => {
    const j = job({ ...FILES, "exwave.toml": 'game = "space-game"\n' });
    await j.deploy();
    expect(j.log).toEqual(["start", "build", "settings", "function hello", "finish"]);
    // Exwave hears that the file has no settings, so Nexus lets people change them again.
    expect(j.sent).toEqual([{}]);
    expect(j.summary()).not.toMatch(/Settings/);
    const nothing = job({ "exwave.toml": 'game = "space-game"\n[server]\nfleet = "main"\n' });
    await expect(nothing.deploy()).rejects.toThrow(/Nothing to deploy/);
    await expect(job({}).deploy()).rejects.toThrow(/There is no exwave\.toml/);
  });

  it("a deploy that is live stays green when only the last report fails", async () => {
    const j = job({ ...FILES, "exwave.toml": 'game = "space-game"\n' }, { refuse: (part) => (part === "finish" ? apiError(409, "github_run_outdated") : undefined) });
    await j.deploy();
    expect(j.said()).toMatch(/::warning title=Exwave::dev is deployed, but Nexus does not show it/);
  });
});

describe("the settings of a push", () => {
  const SETTINGS = '[database]\nmongodb = true\n[player_groups.season-pass]\nname = "Season pass"\n';
  const create = { section: "database" as const, text: "Create the database, MongoDB compatible" };
  const group = { section: "player_groups" as const, text: "Create the player group season-pass" };

  it("go first, and wait until the database is ready", async () => {
    versionOne();
    const notice = { section: "player_groups" as const, text: "The player group beta isn't in the file." };
    const j = job(
      { ...FILES, "exwave.toml": TOML.replace("[envs.dev]", `${SETTINGS}[envs.dev]`), "exwave-assets.lock": lock(1) },
      { settings: [{ changes: [create, group], waiting_for: "database" }, apiError(503, "unavailable"), { waiting_for: "database" }, { notices: [notice] }] },
    );
    await j.deploy();
    expect(j.log).toEqual(["start", "build", "settings", "settings", "settings", "settings", "compare files", "function hello", "files", "finish"]);
    expect(j.sent[0]).toEqual({ database: { mongodb: true }, player_groups: { "season-pass": { name: "Season pass" } } });
    expect(j.summary()).toContain("### Settings\n\n- Create the database, MongoDB compatible\n- Create the player group season-pass\n- The player group beta isn't in the file.\n");
    expect(j.said()).toMatch(/::warning title=Exwave::The player group beta/);
  });

  it("stop the run when one fails, and say what is done", async () => {
    const j = job({ ...FILES, "exwave.toml": `game = "space-game"\n${SETTINGS}` }, { settings: [{ changes: [group], failures: [{ section: "database", text: "No place is free." }] }] });
    await expect(j.deploy()).rejects.toThrow(/stopped:\n {2}\[database\] No place is free\.\nThese are done:\n {2}\[player_groups\] Create the player group season-pass\nRun the deploy again/);
    expect(j.log).toEqual(["start", "build", "settings"]);
  });

  it("have the differences of the environment, and go on after the functions", async () => {
    const toml = 'game = "space-game"\n[functions]\n[variables.root]\nSEASON = "3"\n[envs.dev.variables.root]\nSEASON = "4"\n[envs.beta.logs]\nenabled = true\n';
    const give = { section: "variables" as const, text: "Give the function hello its new variables" };
    const j = job({ ...FILES, "exwave.toml": toml }, { settings: [{ after_functions: true }, { changes: [give] }] });
    await j.deploy();
    expect(j.log).toEqual(["start", "build", "settings", "function hello", "settings", "finish"]);
    expect(j.queries).toEqual(["", "?after_functions=true"]);
    expect(j.sent[1]).toEqual({ variables: { root: { SEASON: "3" } }, overrides: { variables: { root: { SEASON: "4" } } } });
    expect(j.sent[0]).toEqual(j.sent[1]);
    expect(j.summary()).toContain("### Settings after the functions\n\n- Give the function hello its new variables\n");
  });

  it("are enough for a deploy", async () => {
    const j = job({ "exwave.toml": `game = "space-game"\n${SETTINGS}` });
    await j.deploy();
    expect(j.log).toEqual(["start", "settings", "finish"]);
    expect(j.summary()).toMatch(/### Settings\n\nNo change\./);
  });
});

describe("files that Git LFS did not download", () => {
  it("go live from the version in the lock file when it has the same ones", async () => {
    versionOne();
    const j = job({ ...FILES, "Art/hero": pointer("hero"), "Art/map": pointer("map"), "exwave-assets.lock": lock(1) });
    await j.deploy();
    expect(s.live?.version).toBe(1);
    expect(s.versions).toHaveLength(1);
  });

  it("stop the run when that version has other files, or there is none", async () => {
    versionOne();
    const other = job({ ...FILES, "Art/hero": pointer("new hero"), "Art/map": pointer("map"), "exwave-assets.lock": lock(1) });
    await expect(other.deploy()).rejects.toThrow(/in Git LFS and not downloaded here, and version 1, which exwave-assets\.lock names, has other files\. Nothing was deployed\. On a computer with the real files \(git lfs pull\), run exwave assets push, then commit exwave-assets\.lock/);
    const none = job({ ...FILES, "Art/hero": pointer("hero") });
    await expect(none.deploy()).rejects.toThrow(/there is no exwave-assets\.lock that names their version/);
    expect([...other.log, ...none.log].filter((l) => l.startsWith("function") || l === "files")).toEqual([]);
    expect(s.versions).toHaveLength(1);
  });

  it("are never sent from a computer", async () => {
    versionOne();
    const j = job({ ...FILES, "Art/hero": pointer("hero"), "exwave-assets.lock": lock(1) });
    const ctx = testContext({ cwd: j.ctx.cwd, env: { PATH: process.env.PATH, EXWAVE_API_KEY: "exn_ci" }, fetch: s.fetch });
    await expect(assets(ctx, ["push"], { platform: P1 })).rejects.toThrow(/Git LFS has not downloaded Art\/hero, so nothing was sent\. Run git lfs pull first/);
    expect(s.versions).toHaveLength(1);
  });
});
