import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { type Bundle, bundleFunction, digestOf, mountRoot } from "../src/commands/bundle.js";
import { deploy } from "../src/commands/deploy.js";
import { loadConfig } from "../src/config.js";
import { memoryCredentialStore } from "../src/credentials.js";
import { apiError, type Call, capture, fakeFetch, P1, project, tempDir } from "./helpers.js";

const bytesOf = (name: string) => new TextEncoder().encode(`bundle of ${name}`);
const bundler = async (_c: unknown, name: string): Promise<Bundle> => ({ name, path: "", bytes: bytesOf(name), digest: digestOf(bytesOf(name)) });

function withFunctions(names: string[], folder = "functions", dir = project({ folder })): string {
  for (const n of names) {
    mkdirSync(join(dir, folder, n), { recursive: true });
    writeFileSync(join(dir, folder, n, "index.ts"), "export default 1;\n");
  }
  return dir;
}

const github = {
  GITHUB_ACTIONS: "true",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.test/request?api-version=2",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token",
  EXWAVE_GAME: P1,
};

/** GitHub's token service and the Functions API. `live`: name to digest. */
function services(live: Record<string, string> = {}, refuse?: (c: Call) => Response | undefined) {
  let tokens = 0;
  return fakeFetch((c) => {
    if (c.url.startsWith("https://token.test/")) return Response.json({ value: `jwt-${++tokens}` });
    const refused = refuse?.(c);
    if (refused) return refused;
    if (c.method === "GET") {
      return Response.json({ data: Object.entries(live).map(([name, digest]) => ({ name, active_deployment: { id: `dep-${name}`, version: 4, digest } })), next_cursor: null });
    }
    return Response.json({ id: "dep_new", version: 5, active: true }, { status: 201 });
  });
}
const uploads = (calls: Call[]) => calls.filter((c) => c.method === "POST").map((c) => c.url.split("/").at(-2));

describe("functions deploy: what is sent", () => {
  const env = { EXWAVE_API_KEY: "exn_test", EXWAVE_GAME: P1 };

  it("sends only the functions that changed, and warns about the missing ones", async () => {
    const dir = withFunctions(["a", "b"]);
    const { fetch, calls } = services({ a: digestOf(bytesOf("a")), b: "sha256:old", gone: "sha256:x" });
    const out = capture();
    await deploy(loadConfig(dir, env), [], env, out, { bundler, fetchImpl: fetch });
    expect(uploads(calls)).toEqual(["b"]);
    expect(out.lines).toEqual([expect.stringContaining("b: version 5 live"), "a: no change, version 4 stays live"]);
    expect(out.errors.at(-1)).toMatch(/^Warning: gone is live in Exwave but not in this folder/);
  });

  it("sends an unchanged function again with --no-activate, and one without a digest", async () => {
    const dir = withFunctions(["a"]);
    for (const [live, activate] of [[{ a: digestOf(bytesOf("a")) }, false], [{ a: undefined as unknown as string }, true]] as const) {
      const { fetch, calls } = services(live);
      await deploy(loadConfig(dir, env), [], env, capture(), { bundler, fetchImpl: fetch, activate });
      expect(uploads(calls)).toEqual(["a"]);
    }
  });

  it("sends nothing when one build fails", async () => {
    const dir = withFunctions(["a", "b"]);
    const { fetch, calls } = services();
    const failing = async (c: unknown, name: string) => {
      if (name === "b") throw new Error("syntax error");
      return bundler(c, name);
    };
    await expect(deploy(loadConfig(dir, env), [], env, capture(), { bundler: failing, fetchImpl: fetch })).rejects.toThrow("syntax error");
    expect(uploads(calls)).toEqual([]);
  });

  it("deploys the first function of a game", async () => {
    const dir = withFunctions(["a"]);
    const { fetch, calls } = services({}, (c) => (c.method === "GET" ? apiError(404, "functions_not_enabled") : undefined));
    await deploy(loadConfig(dir, env), [], env, capture(), { bundler, fetchImpl: fetch });
    expect(uploads(calls)).toEqual(["a"]);
  });

  it("sends everything when the key may not list functions", async () => {
    const dir = withFunctions(["a"]);
    const { fetch, calls } = services({}, (c) => (c.method === "GET" ? apiError(403, "permission_denied") : undefined));
    await deploy(loadConfig(dir, env), [], env, capture(), { bundler, fetchImpl: fetch });
    expect(uploads(calls)).toEqual(["a"]);
  });
});

describe("functions deploy on GitHub", () => {
  it("signs in with GitHub's token, asked again after the build", async () => {
    const dir = withFunctions(["a"]);
    const summary = join(dir, "summary.md");
    const { fetch, calls } = services({ gone: "sha256:x" });
    const env = { ...github, GITHUB_STEP_SUMMARY: summary };
    const out = capture();
    await deploy(loadConfig(dir, env), [], env, out, { bundler, fetchImpl: fetch });
    const asked = calls.filter((c) => c.url.startsWith("https://token.test/"));
    expect(asked).toHaveLength(2);
    expect(new URL(asked[0]!.url).searchParams.get("audience")).toBe("https://api.exwave.net");
    expect(new URL(asked[0]!.url).searchParams.get("api-version")).toBe("2");
    expect(asked[0]!.headers.authorization).toBe("Bearer runner-token");
    expect(calls.find((c) => c.url.includes("/functions") && c.method === "GET")!.headers.authorization).toBe("Bearer jwt-1");
    expect(calls.find((c) => c.method === "POST")!.headers.authorization).toBe("Bearer jwt-2");
    expect(out.errors.at(-1)).toMatch(/^::warning title=Exwave::gone is live/);
    expect(readFileSync(summary, "utf8")).toContain("| a | Version 5 is live |");
  });

  it("uses the key when there is one", async () => {
    const dir = withFunctions(["a"]);
    const env = { ...github, EXWAVE_API_KEY: "exn_test" };
    const { fetch, calls } = services();
    await deploy(loadConfig(dir, env), [], env, capture(), { bundler, fetchImpl: fetch });
    expect(calls.every((c) => c.headers.authorization === "Bearer exn_test")).toBe(true);
  });

  it("stops before the build when deploys are paused or the repository is refused", async () => {
    const dir = withFunctions(["a"]);
    for (const [status, code, hint] of [
      [409, "github_deploys_paused", /409 github_deploys_paused/],
      [403, "github_not_connected", /403 github_not_connected/],
      [403, "github_source_refused", /403 github_source_refused/],
    ] as const) {
      const { fetch } = services({}, () => apiError(status, code));
      let built = 0;
      const counting = async (c: unknown, name: string) => (built++, bundler(c, name));
      await expect(deploy(loadConfig(dir, github), [], github, capture(), { bundler: counting, fetchImpl: fetch })).rejects.toThrow(hint);
      expect(built).toBe(0);
    }
  });

  it("explains a missing permission and a slug", async () => {
    const dir = withFunctions(["a"]);
    const none = { GITHUB_ACTIONS: "true", EXWAVE_GAME: P1 };
    await expect(deploy(loadConfig(dir, none), [], none, capture(), { bundler })).rejects.toThrow(/id-token: write/);
    const slug = { ...github, EXWAVE_GAME: "space-game" };
    await expect(deploy(loadConfig(dir, slug), [], slug, capture(), { bundler })).rejects.toThrow(/takes the game's ID/);
  });
});

/** A stand-in for edge-runtime. It refuses or fattens a build that sees package.json, as `mode` says. */
function fakeRuntime(mode: "unlisted" | "too-big" | "broken", then = `printf small > "$5"`): string {
  const path = join(tempDir(), "edge-runtime");
  const failing = {
    unlisted: `echo "Could not find a matching package for 'npm:x' in the node_modules directory" >&2; exit 1`,
    "too-big": `head -c 22000000 /dev/zero > "$5"; exit 0`,
    broken: `echo "syntax error in index.ts" >&2; exit 1`,
  }[mode];
  writeFileSync(path, `#!/bin/sh\nif [ -z "$DENO_NO_PACKAGE_JSON" ]; then ${failing}; fi\n${then}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe.skipIf(process.platform === "win32")("bundling next to a package.json", () => {
  it("builds without package.json when it does not list a package, or when node_modules is too big", async () => {
    const dir = withFunctions(["a"]);
    writeFileSync(join(dir, "package.json"), "{}");
    for (const [mode, why] of [["unlisted", /does not list a package/], ["too-big", /over the 20 MiB limit/]] as const) {
      const b = await bundleFunction(loadConfig(dir, {}), "a", { ...process.env, EXWAVE_EDGE_RUNTIME_BIN: fakeRuntime(mode) });
      expect(new TextDecoder().decode(b.bytes)).toBe("small");
      expect(b.withoutPackageJson).toMatch(why);
    }
  });

  it("shows any other error, and does not hide it with a second build", async () => {
    const dir = withFunctions(["a"]);
    writeFileSync(join(dir, "package.json"), "{}");
    await expect(bundleFunction(loadConfig(dir, {}), "a", { ...process.env, EXWAVE_EDGE_RUNTIME_BIN: fakeRuntime("broken") })).rejects.toThrow(/syntax error in index.ts\nBundling a failed/);
  });

  it("names the real problem when the second build fails too", async () => {
    const dir = withFunctions(["a"]);
    writeFileSync(join(dir, "package.json"), "{}");
    const env = { ...process.env, EXWAVE_EDGE_RUNTIME_BIN: fakeRuntime("unlisted", `echo "Module not found missing.ts" >&2; exit 1`) };
    const error = await bundleFunction(loadConfig(dir, {}), "a", env).then(String, String);
    expect(error).toMatch(/Module not found missing.ts\nBundling a failed/);
    expect(error).not.toContain("matching package");
  });
});

describe("the functions folder", () => {
  it("--folder names it, from the current folder", async () => {
    const dir = withFunctions(["a"], "apps/backend/functions", tempDir());
    const { fetch, calls } = services();
    const env = { EXWAVE_API_KEY: "exn_test", EXWAVE_EDGE_RUNTIME_BIN: fakeRuntime("broken"), DENO_NO_PACKAGE_JSON: "1", PATH: process.env.PATH! };
    const code = await main(["functions", "deploy", "--game", P1, "--folder", "apps/backend/functions"], dir, env, capture(), { store: memoryCredentialStore(), fetch });
    expect(code).toBe(0);
    expect(uploads(calls)).toEqual(["a"]);
  });

  it("Docker sees the whole repository, or both folders without one", () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    expect(mountRoot(join(repo, "apps/backend"), join(repo, "apps/backend/functions"))).toBe(repo);
    const plain = tempDir();
    expect(mountRoot(join(plain, "apps/a"), join(plain, "apps/b/functions"))).toBe(join(plain, "apps"));
    expect(mountRoot(plain, join(plain, "functions"))).toBe(plain);
  });
});
