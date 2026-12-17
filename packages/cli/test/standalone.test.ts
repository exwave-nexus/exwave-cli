import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { templatesDir } from "../src/commands/new.js";
import { runtimeDir } from "../src/commands/serve.js";
import { cliVersion } from "../src/context.js";

describe("standalone binary", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    const cache = mkdtempSync(join(tmpdir(), "exwave-cache-"));
    process.env.XDG_CACHE_HOME = cache;
    process.env.LOCALAPPDATA = cache;
    globalThis.__EXWAVE_STANDALONE__ = {
      version: "9.9.9-test",
      files: {
        "templates/starter/exwave.json": '{"functionsDir":"functions"}\n',
        "templates/starter/functions/hello/index.ts": "// hello\n",
        "runtime/main/index.ts": "// main\n",
      },
      keyring: () => {
        throw new Error("no keyring");
      },
    };
  });
  afterEach(() => {
    globalThis.__EXWAVE_STANDALONE__ = undefined;
    process.env = { ...saved };
  });

  it("reports the embedded version", () => {
    expect(cliVersion()).toBe("9.9.9-test");
  });

  it("writes the embedded files to the cache once and reuses them", () => {
    const templates = templatesDir();
    expect(readFileSync(join(templates, "starter", "functions", "hello", "index.ts"), "utf8")).toBe("// hello\n");
    expect(templatesDir()).toBe(templates);
    const runtime = runtimeDir();
    expect(readFileSync(join(runtime, "index.ts"), "utf8")).toBe("// main\n");
    expect(existsSync(join(runtime, "..", "..", "templates", "starter", "exwave.json"))).toBe(true);
  });
});
