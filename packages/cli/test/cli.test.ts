import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { digestOf } from "../src/commands/bundle.js";
import { deploy } from "../src/commands/deploy.js";
import { logs } from "../src/commands/logs.js";
import { redeploy, rollback } from "../src/commands/manage.js";
import { loadConfig, parseProjectFile } from "../src/config.js";
import { memoryCredentialStore } from "../src/credentials.js";
import type { Output } from "../src/output.js";
import { parseSse } from "../src/logs.js";
import { parseDotenv } from "../src/validate.js";
import { projectToml } from "./helpers.js";

const PLATFORM = "11111111-1111-1111-1111-111111111111";

function capture(): Output & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), color: false };
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(respond: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetch: f, calls };
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "exwave-cli-"));
  writeFileSync(join(dir, "exwave.toml"), projectToml({ game: PLATFORM }));
  return dir;
}

const env = { EXWAVE_API_KEY: "exn_test" } as NodeJS.ProcessEnv;

describe("functions new", () => {
  it("sets up a project from the starter template, then adds a function", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exwave-new-"));
    const out = capture();
    expect(await main(["functions", "new", "grant-reward", "--platform", PLATFORM], dir, {}, out)).toBe(0);
    expect(parseProjectFile(readFileSync(join(dir, "exwave.toml"), "utf8")).game).toBe(PLATFORM);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".env.local");
    expect(existsSync(join(dir, "_gitignore"))).toBe(false);
    expect(existsSync(join(dir, "functions", "hello"))).toBe(false);
    const src = readFileSync(join(dir, "functions", "grant-reward", "index.ts"), "utf8");
    expect(src).toContain("defineFunction");
    expect(src).toContain("/grant-reward");

    expect(await main(["functions", "new", "Bad_Name"], dir, {}, out)).toBe(1);
    expect(out.errors.at(-1)).toMatch(/Invalid function name/);
    expect(await main(["functions", "new", "grant-reward"], dir, {}, out)).toBe(1);
  });
});

describe("functions deploy", () => {
  it("uploads the bundle with digest and runtime headers", async () => {
    const dir = project();
    const bytes = new TextEncoder().encode("eszip-bytes");
    const { fetch, calls } = fakeFetch(() =>
      Response.json({ id: "dep_1", version: 3, digest: digestOf(bytes), active: true }, { status: 201 }),
    );
    const out = capture();
    await deploy(loadConfig(dir, env), ["hello"], env, out, {
      sourceVersion: "abc123",
      fetchImpl: fetch,
      bundler: async (_c, name) => ({ name, path: "", bytes, digest: digestOf(bytes) }),
    });
    expect(calls.map((x) => x.method)).toEqual(["GET", "POST"]);
    const c = calls[1]!;
    expect(c.url).toBe(`https://api.exwave.net/v1/platforms/${PLATFORM}/functions/hello/deployments`);
    expect(c.headers.authorization).toBe("Bearer exn_test");
    expect(c.headers["content-type"]).toBe("application/octet-stream");
    expect(c.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.headers["x-exwave-bundle-digest"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(c.headers["x-exwave-runtime-version"]).toBe("1.80.0");
    expect(c.headers["x-exwave-source-version"]).toBe("abc123");
    expect(out.lines[0]).toContain(`version 3 live at https://functions-prod.exwave.net/${PLATFORM}/hello`);
  });

  it("explains a missing key and Exwave errors in both shapes", async () => {
    const dir = project();
    const out = capture();
    expect(await main(["functions", "deploy", "hello"], dir, {}, out, { store: memoryCredentialStore() })).toBe(3);
    expect(out.errors[0]).toMatch(/EXWAVE_API_KEY/);

    for (const body of [
      { error: "permission_denied", message: "missing functions: write" },
      { error: { code: "permission_denied", message: "missing functions: write" } },
    ]) {
      const { fetch } = fakeFetch(() => Response.json(body, { status: 403 }));
      await expect(
        deploy(loadConfig(dir, env), ["hello"], env, capture(), {
          fetchImpl: fetch,
          bundler: async (_c, name) => ({ name, path: "", bytes: new Uint8Array(1), digest: digestOf(new Uint8Array(1)) }),
        }),
      ).rejects.toThrow(/403 permission_denied.*Check the API key/);
    }
  });
});

describe("rollback", () => {
  it("activates the previous version by default", async () => {
    const deps = [
      { id: "dep_3", version: 3, digest: "sha256:c", active: true },
      { id: "dep_2", version: 2, digest: "sha256:b", active: false },
      { id: "dep_1", version: 1, digest: "sha256:a", active: false },
    ];
    const { fetch, calls } = fakeFetch((c) =>
      c.method === "GET" ? Response.json({ data: deps, next_cursor: null }) : Response.json({ ...deps[1], active: true }),
    );
    const out = capture();
    await rollback(loadConfig(project(), env), "hello", undefined, out, fetch);
    expect(calls[1]!.url).toBe(`https://api.exwave.net/v1/platforms/${PLATFORM}/functions/hello/deployments/dep_2/activate`);
    expect(out.lines[0]).toBe("hello: version 2 is live.");
  });

  it("names the version it went back to when Exwave gives it a new number", async () => {
    const deps = [
      { id: "dep_2", version: 2, digest: "sha256:b", active: true },
      { id: "dep_1", version: 1, digest: "sha256:a", active: false },
    ];
    const { fetch } = fakeFetch((c) =>
      c.method === "GET" ? Response.json({ data: deps, next_cursor: null }) : Response.json({ id: "dep_3", version: 3, digest: "sha256:a", active: true }),
    );
    const out = capture();
    await rollback(loadConfig(project(), env), "hello", undefined, out, fetch);
    expect(out.lines[0]).toBe("hello: back to version 1, live as version 3.");
  });
});

describe("redeploy", () => {
  it("redeploys each function, and refuses a bad name before any", async () => {
    const { fetch, calls } = fakeFetch(() => Response.json({}));
    const out = capture();
    await redeploy(loadConfig(project(), env), ["hello", "daily"], out, fetch);
    expect(calls.map((c) => [c.method, c.url.split(`/v1/platforms/${PLATFORM}/`)[1]])).toEqual([
      ["POST", "functions/hello/redeploy"],
      ["POST", "functions/daily/redeploy"],
    ]);
    expect(out.lines[0]).toBe("Redeployed hello, daily with the latest variables.");
    await expect(redeploy(loadConfig(project(), env), ["hello", "Bad"], out, fetch)).rejects.toThrow(/Invalid function name/);
    expect(calls).toHaveLength(2);
  });
});

describe("logs", () => {
  it("queries Exwave Logs for the function and prints oldest first", async () => {
    const { fetch, calls } = fakeFetch(() =>
      Response.json({
        data: [
          { time: "2026-12-03T14:00:02Z", labels: { level: "error" }, message: "second", metadata: { request_id: "req_1" } },
          { time: "2026-12-03T14:00:01Z", labels: { level: "info" }, message: "first" },
        ],
        next_cursor: null,
      }),
    );
    const out = capture();
    await logs(loadConfig(project(), env), "hello", out, { fetchImpl: fetch, level: ["error", "warn"], since: "1h" });
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe(`https://api.exwave.net/v1/platforms/${PLATFORM}/logs/query`);
    expect(url.searchParams.get("source")).toBe("function");
    expect(url.searchParams.get("function")).toBe("hello");
    expect(url.searchParams.getAll("level")).toEqual(["error", "warn"]);
    expect(Number(url.searchParams.get("start"))).toBeGreaterThan(Date.now() - 3_700_000);
    expect(out.lines).toEqual([
      "2026-12-03T14:00:01Z INFO  first",
      "2026-12-03T14:00:02Z ERROR second request_id=req_1",
    ]);
  });

  it("parses SSE lines, dropped events and heartbeats", async () => {
    const text = ": heartbeat\n\nevent: lines\ndata: {\"lines\":[{\"time\":\"t\",\"labels\":{},\"message\":\"m\"}]}\n\nevent: dropped\ndata: {\"dropped\":4}\n\n";
    const stream = new Response(text).body!;
    const events = [];
    for await (const e of parseSse(stream)) events.push(e);
    expect(events.map((e) => e.event)).toEqual(["lines", "dropped"]);
  });
});

describe("dotenv", () => {
  it("handles quotes, comments and export", () => {
    expect(parseDotenv("A=1 # c\nB='x y'\nC=\"a\\nb\"\n#D=2\nexport E=e")).toEqual({ A: "1", B: "x y", C: "a\nb", E: "e" });
  });
});

describe("help", () => {
  it("prints usage", async () => {
    const out = capture();
    expect(await main([], "/", {}, out)).toBe(0);
    expect(out.lines[0]).toMatch(/functions <command>\s+Exwave Functions/);
    expect(out.lines[0]).toContain("run [--env <name>] -- <cmd>");
  });
});

describe("serve", () => {
  it("ships the local main worker as index.ts, the entrypoint edge-runtime looks for", async () => {
    const { runtimeDir } = await import("../src/commands/serve.js");
    expect(existsSync(join(runtimeDir(), "index.ts"))).toBe(true);
  });
});
