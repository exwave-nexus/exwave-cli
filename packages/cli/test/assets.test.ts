import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AssetFile, formatManifest, manifestDigest, parseManifest, scanFolder } from "../src/assets/manifest.js";
import { assets, deployAssets, formatBytes } from "../src/commands/assets.js";
import type { Context } from "../src/context.js";
import { API, apiError, type Call, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const file = (path: string, text: string): AssetFile => ({ path, sha256: sha(text), size: Buffer.byteLength(text) });

function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Takes the uploads of files, which do not go through fetch. */
const puts = new Map<string, (body: Buffer) => number>();
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => res.writeHead(puts.get(req.url!)!(Buffer.concat(chunks))).end());
});
beforeAll(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r())));
afterAll(() => {
  server.close();
});

/** Asset Storage in memory: files are uploaded to the server above, the rest goes to storage.test. */
function fakeStorage(over: { enabled?: boolean; quota?: number; failPuts?: number; ownRule?: boolean } = {}) {
  const stored = new Map<string, Buffer>();
  const uploads = new Map<string, { path: string; body?: Buffer; length: number }>();
  const rules: string[] = [];
  const calls: Call[] = [];
  const state = { enabled: over.enabled ?? true, location: "eu", failPuts: over.failPuts ?? 0, clock: 0 };
  const times = new Map<string, string>();
  const base = `/v1/platforms/${P1}/assets`;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.origin === "https://storage.test") {
      const key = decodeURIComponent(url.pathname.slice(1));
      if (method === "PUT") {
        const up = uploads.get(key)!;
        up.body = Buffer.from(await new Response(init!.body as BodyInit).arrayBuffer());
        return new Response(null, { status: 200 });
      }
      return new Response(new Uint8Array(stored.get(key)!));
    }
    expect(url.origin).toBe(API);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.slice(base.length);
    calls.push({ method, url: `${path}${url.search}`, headers: {}, body });
    const storage = () => Response.json({ location: state.location, access_mode: "read_write", quota_bytes: over.quota ?? 1e9, used_bytes: 0, reserved_bytes: 0 });
    if (path === "/storage" && method === "PUT") {
      state.enabled = true;
      state.location = body.location;
      return storage();
    }
    if (!state.enabled) return apiError(409, "storage_not_enabled");
    if (path === "/storage") return storage();
    if (path === "" && method === "GET") {
      // Two per page, to follow cursors.
      const all = [...stored.keys()].filter((k) => k.startsWith(url.searchParams.get("prefix")!)).sort();
      const from = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({ data: all.slice(from, from + 2).map((p) => ({ path: p, size: stored.get(p)!.length, updated_at: times.get(p) })), next_cursor: from + 2 < all.length ? String(from + 2) : null });
    }
    if (path === "/uploads") {
      const id = `up${uploads.size + 1}`;
      uploads.set(id, { path: body.path, length: body.content_length });
      const key = `/${randomUUID()}`;
      puts.set(key, (content) => {
        if (state.failPuts-- > 0) return 503;
        uploads.get(id)!.body = content;
        return 200;
      });
      const url = body.path.includes("/objects/") ? `http://127.0.0.1:${(server.address() as AddressInfo).port}${key}` : `https://storage.test/${id}`;
      return Response.json({ upload_id: id, method: "PUT", url, headers: { "content-type": body.content_type } }, { status: 201 });
    }
    const complete = /^\/uploads\/(\w+)\/complete$/.exec(path);
    if (complete) {
      const up = uploads.get(complete[1]!)!;
      expect(up.body?.length).toBe(up.length);
      stored.set(up.path, up.body!);
      times.set(up.path, new Date(Date.UTC(2026, 0, 1, 0, state.clock++)).toISOString());
      return Response.json({ path: up.path });
    }
    if (path === "/downloads") {
      return Response.json({ files: body.paths.map((p: string) => (stored.has(p) ? { path: p, url: `https://storage.test/${encodeURIComponent(p)}` } : { path: p, error: { code: "not_found" } })) });
    }
    if (path === "/rules" && method === "GET") return Response.json({ data: rules.map((pattern) => ({ pattern })), next_cursor: null });
    if (path === "/rules") {
      if (over.ownRule && body.pattern.endsWith("**")) return apiError(409, "rule_overlaps");
      expect(body.read).toEqual({ everyone: true });
      rules.push(body.pattern);
      return Response.json(body, { status: 201 });
    }
    return apiError(404, "not_found", `${method} ${path}`);
  }) as typeof fetch;
  const json = (path: string) => JSON.parse(stored.get(`_exwave/assets/${path}`)!.toString());
  const objects = () => [...stored.keys()].filter((k) => k.includes("/objects/")).map((k) => k.split("/").at(-1)!);
  return { fetch: fetchImpl, stored, rules, calls, state, json, objects };
}

function game(storage: ReturnType<typeof fakeStorage>, files: Record<string, string> = {}, over: Partial<Context> = {}, section = `\n[assets]\nfolder = "assets"\n`) {
  const ctx = testContext({ env: { EXWAVE_API_KEY: "exn_ci" }, fetch: storage.fetch, ...over });
  writeFileSync(join(ctx.cwd, "exwave.toml"), `game = "${P1}"\n${section}`);
  mkdirSync(join(ctx.cwd, "assets"));
  for (const [path, text] of Object.entries(files)) write(join(ctx.cwd, "assets"), path, text);
  return ctx;
}

const manifestOf = (ctx: Context) => parseManifest(readFileSync(join(ctx.cwd, "exwave-assets.lock"), "utf8"), "manifest");

describe("the asset manifest", () => {
  it("reads back what it writes, sorted, whatever the line endings", () => {
    const files = [file("b/two words.txt", "2"), file("a.txt", "")];
    const text = formatManifest(files);
    expect(text.split("\n")[1]).toBe(`${sha("")} 0 a.txt`);
    expect(parseManifest(text, "m")).toEqual([files[1], files[0]]);
    expect(parseManifest(text.replaceAll("\n", "\r\n"), "m")).toEqual([files[1], files[0]]);
    expect(manifestDigest(files)).toBe(manifestDigest([...files].reverse()));
  });

  it("refuses paths that leave the folder, repeats and merge conflicts", () => {
    for (const path of ["../x", "/etc/passwd", "a/../../x", "C:/x", "a\\b", "a//b"]) {
      expect(() => parseManifest(`${sha("x")} 1 ${path}\n`, "m"), path).toThrow(/cannot be an asset/);
    }
    expect(() => parseManifest(`${sha("x")} 1 a\n${sha("y")} 1 a\n`, "m")).toThrow(/there twice/);
    expect(() => parseManifest(`<<<<<<< HEAD\n`, "m")).toThrow(/merge conflicts/);
  });

  it("scans a folder without hidden, .meta and linked files", async () => {
    const dir = tempDir();
    for (const p of ["levels/one.bin", "a.png", "a.png.meta", ".git/config", ".DS_Store", "Thumbs.db"]) write(dir, p, p);
    symlinkSync("/etc/hostname", join(dir, "link"));
    const skipped: string[] = [];
    expect((await scanFolder(dir, skipped)).map((f) => f.path)).toEqual(["a.png", "levels/one.bin"]);
    expect(skipped).toEqual(["link"]);
  });

  it("shows sizes", () => {
    expect([0, 1023, 1536, 1024 ** 2 - 1, 5 * 1024 ** 3].map(formatBytes)).toEqual(["0 B", "1023 B", "1.5 KiB", "1.0 MiB", "5.0 GiB"]);
  });
});

describe("exwave assets", () => {
  it("push uploads each content once, then only what changed, and writes the manifest", async () => {
    const s = fakeStorage();
    const ctx = game(s, { "a.txt": "same", "copy.txt": "same", "empty.txt": "", "levels/one.bin": "one" });
    await assets(ctx, ["push"], {});
    expect(s.objects().sort()).toEqual([sha("same"), sha(""), sha("one")].sort());
    expect(manifestOf(ctx).map((f) => f.path)).toEqual(["a.txt", "copy.txt", "empty.txt", "levels/one.bin"]);
    // Nothing is live, and players can read nothing, before a publish.
    expect(s.rules).toEqual([]);

    write(join(ctx.cwd, "assets"), "levels/one.bin", "changed");
    s.calls.length = 0;
    ctx.out.json = true;
    await assets(ctx, ["push"], {});
    expect(s.calls.filter((c) => c.url === "/uploads").map((c) => (c.body as { path: string }).path)).toEqual([`_exwave/assets/objects/${sha("changed")}`]);
    expect(JSON.parse(ctx.out.lines.at(-1)!)).toMatchObject({ files: 4, uploaded: 1, dry_run: false });
  });

  it("push --dry-run changes nothing", async () => {
    const s = fakeStorage({ enabled: false });
    const ctx = game(s, { "a.txt": "a" });
    await assets(ctx, ["push"], { dryRun: true });
    expect(ctx.out.errors.join("\n")).toMatch(/Would upload 1 file \(1 B\) of 1/);
    expect(existsSync(join(ctx.cwd, "exwave-assets.lock"))).toBe(false);
    const bare = game(s, { "a.txt": "a" }, {}, "");
    await assets(bare, ["push"], { dryRun: true, folder: "assets" });
    expect(readFileSync(join(bare.cwd, "exwave.toml"), "utf8")).not.toMatch(/assets/);
    expect(s.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("push tries again when the storage is busy", async () => {
    const s = fakeStorage({ failPuts: 2 });
    await assets(game(s, { "a.txt": "a" }), ["push"], {});
    expect(s.objects()).toEqual([sha("a")]);
  });

  it("push stores nothing when a file changes while it uploads", async () => {
    const s = fakeStorage();
    const ctx = game(s, { "a.txt": "before" });
    const inner = ctx.fetch;
    ctx.fetch = (async (input, init) => {
      if (String(input).endsWith("/uploads")) write(join(ctx.cwd, "assets"), "a.txt", "after!");
      return inner(input, init);
    }) as typeof fetch;
    await expect(assets(ctx, ["push"], {})).rejects.toThrow(/a.txt changed while it was uploading/);
    expect(s.objects()).toEqual([]);
  });

  it("push refuses what does not fit before uploading anything", async () => {
    const s = fakeStorage({ quota: 3 });
    await expect(assets(game(s, { "a.txt": "four" }), ["push"], {})).rejects.toThrow(/Not enough space: this push needs 4 B/);
    expect(s.objects()).toEqual([]);
    await expect(assets(game(fakeStorage({ quota: 0 }), { "a.txt": "a" }), ["push"], {})).rejects.toThrow(/This game has no plan/);
  });

  it("push asks for the folder and the location the first time, or names the flags", async () => {
    const s = fakeStorage({ enabled: false });
    await expect(assets(game(s, { a: "a" }, {}, ""), ["push"], {})).rejects.toThrow(/Pass --folder <path>/);
    await expect(assets(game(s, { a: "a" }), ["push"], {})).rejects.toThrow(/--location fr or --location eu/);
    expect(s.state.enabled).toBe(false);
    const prompt = scriptedPrompt([1], [], ["assets"]);
    const ctx = game(s, { a: "a" }, { prompt }, "");
    await assets(ctx, ["push"], {});
    expect(s.state).toMatchObject({ enabled: true, location: "fr" });
    expect(readFileSync(join(ctx.cwd, "exwave.toml"), "utf8")).toMatch(/\n\[assets\]\nfolder = "assets"\n$/);
  });

  it("publish makes the manifest live for players, and an old name rolls back", async () => {
    const s = fakeStorage();
    const ctx = game(s, { "a.txt": "one" });
    await assets(ctx, ["push"], {});
    await assets(ctx, ["publish", "v1"], {});
    expect(s.rules).toEqual(["_exwave/assets/objects/**", "_exwave/assets/live.json"]);
    expect(s.json("live.json")).toMatchObject({ format: 1, version: "v1", files: [file("a.txt", "one")] });

    write(join(ctx.cwd, "assets"), "a.txt", "two");
    await assets(ctx, ["push"], {});
    await assets(ctx, ["publish", "v2"], {});
    expect(s.json("live.json").version).toBe("v2");

    await expect(assets(ctx, ["publish", "v1"], {})).rejects.toThrow(/already published .* Pass --yes/);
    await assets(ctx, ["publish", "v1"], { yes: true });
    expect(s.json("live.json")).toMatchObject({ version: "v1", files: [file("a.txt", "one")] });

    await assets(ctx, ["ls"], { versions: true });
    expect(ctx.out.lines.filter((l) => /^v\d/.test(l)).map((l) => l.replace(/ +/g, " "))).toEqual(["v2 2026-01-01 00:04", "v1 2026-01-01 00:01 live"]);
  });

  it("publish refuses files that were never pushed, and bad names", async () => {
    const s = fakeStorage();
    const ctx = game(s);
    await expect(assets(ctx, ["publish", "v1"], {})).rejects.toThrow(/Run exwave assets push first/);
    writeFileSync(join(ctx.cwd, "exwave-assets.lock"), formatManifest([file("a.txt", "a")]));
    await expect(assets(ctx, ["publish", "v1"], {})).rejects.toThrow(/1 file of v1 is not stored \(a.txt\)/);
    await expect(assets(ctx, ["publish", "../v1"], {})).rejects.toThrow(/cannot be a version name/);
    expect(s.stored.size).toBe(0);
  });

  it("publish says when the studio's own rule is in the way", async () => {
    const s = fakeStorage({ ownRule: true });
    const ctx = game(s, { a: "a" });
    await assets(ctx, ["push"], {});
    await assets(ctx, ["publish", "v1"], {});
    expect(ctx.out.errors.join("\n")).toMatch(/One of your access rules overlaps _exwave\/assets\/objects\/\*\*/);
  });

  it("pull downloads what is missing, and keeps changes unless forced", async () => {
    const s = fakeStorage();
    const ctx = game(s, { "a.txt": "a", "deep/b.txt": "b", "empty.txt": "" });
    await assets(ctx, ["push"], {});
    await assets(ctx, ["publish", "v1"], {});
    const other = game(s, { "a.txt": "mine" });
    await expect(assets(other, ["pull"], {})).rejects.toThrow(/There is no exwave-assets.lock here/);
    await expect(assets(other, ["pull", "v1"], {})).rejects.toThrow(/Pass --force/);
    const read = (p: string) => readFileSync(join(other.cwd, "assets", p), "utf8");
    expect(read("a.txt")).toBe("mine");
    await assets(other, ["pull", "v1"], { force: true });
    expect([read("a.txt"), read("deep/b.txt"), read("empty.txt")]).toEqual(["a", "b", ""]);
    expect(manifestOf(other)).toEqual(manifestOf(ctx));
    await expect(assets(other, ["pull", "v9"], {})).rejects.toThrow(/No published version v9/);
  });

  it("pull refuses content that does not match its hash, and leaves no partial file", async () => {
    const s = fakeStorage();
    const ctx = game(s);
    writeFileSync(join(ctx.cwd, "exwave-assets.lock"), formatManifest([file("a.txt", "a")]));
    s.stored.set(`_exwave/assets/objects/${sha("a")}`, Buffer.from("b"));
    await expect(assets(ctx, ["pull"], {})).rejects.toThrow(/does not match its hash/);
    expect((await import("node:fs")).readdirSync(join(ctx.cwd, "assets"))).toEqual([]);
  });

  it("ls compares the folder with the manifest", async () => {
    const ctx = game(fakeStorage(), { "new.txt": "n", "changed.txt": "now" });
    writeFileSync(join(ctx.cwd, "exwave-assets.lock"), formatManifest([file("changed.txt", "before"), file("gone.txt", "g")]));
    await assets(ctx, ["ls"], {});
    expect(ctx.out.lines.map((l) => l.replace(/ +/g, " ").trim())).toEqual(["PATH SIZE", "changed.txt 6 B changed", "gone.txt 1 B missing here", "new.txt 1 B not pushed"]);
  });

  it("deploy pushes and publishes, does nothing twice, and never reuses a name for other files", async () => {
    const s = fakeStorage();
    const ctx = game(s, { a: "a" });
    await deployAssets(ctx, { tag: "v1" });
    expect(s.json("live.json").version).toBe("v1");
    s.calls.length = 0;
    await deployAssets(ctx, {});
    expect(s.calls.some((c) => c.url === "/uploads")).toBe(false);
    write(join(ctx.cwd, "assets"), "a", "b");
    await expect(deployAssets(ctx, { tag: "v1" })).rejects.toThrow(/v1 was already published with other files/);
    // No Git here: the version is named after its content.
    await deployAssets(ctx, {});
    expect(s.json("live.json").version).toMatch(/^[0-9a-f]{12}$/);
  });
});
