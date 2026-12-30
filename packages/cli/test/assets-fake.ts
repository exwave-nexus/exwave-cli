import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AssetFile } from "../src/assets/files.js";
import { API, type Call } from "./helpers.js";

export const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const file = (path: string, text: string): AssetFile => ({ path, sha256: sha(text), size: Buffer.byteLength(text) });

interface FakeVersion {
  number: number;
  name?: string;
  files: AssetFile[];
  based_on?: number | null;
  merged?: number | null;
  on_branch?: boolean;
  branch?: string;
  commit?: string;
  message?: string;
  author?: string;
}
interface FakeDeployment {
  id: string;
  /** Null when only tags and rules were saved. */
  version: number | null;
  tags: Record<string, string[]>;
  access: Record<string, unknown>;
  commit_version?: number;
}

/**
 * Asset Storage in memory, as docs/asset-versions.md describes it. Uploads go to a real
 * local server, because the CLI does not send files through fetch. Like the real storage,
 * it refuses bytes that do not match their hash.
 */
export class FakeAssets {
  readonly contents = new Map<string, Buffer>();
  readonly arrived = new Map<string, Buffer>();
  readonly versions: FakeVersion[] = [];
  readonly deployments: FakeDeployment[] = [];
  readonly calls: Call[] = [];
  enabled = true;
  location = "eu";
  failPuts = 0;
  offline = false;
  /** So many requests for a new version fail without an answer. */
  loseVersions = 0;
  /** A key made for game servers: only the routes for game files. */
  serverKey = false;
  /** A member's key: sends and gets versions, nothing else. */
  memberKey = false;
  /** Runs before a deployment is made, to let something else go live first. */
  beforeDeploy?: () => void;
  /** Runs after a comparison, to let a colleague push first. */
  beforeVersion?: () => void;
  /** What a deployment would undo of the changes somebody else made. */
  undoes: { kind: string; tag: string | null; files: number; examples: string[]; message: string }[] = [];
  private links = new Map<string, { sha256: string; size: number }>();

  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeAssets> {
    let fake!: FakeAssets;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
        const body = Buffer.concat(chunks);
        const link = fake.links.get(req.url!)!;
        if (fake.failPuts-- > 0) return res.writeHead(503).end();
        if (sha(body) !== link.sha256 || req.headers["x-amz-checksum-sha256"] !== link.sha256) return res.writeHead(400).end();
        fake.arrived.set(link.sha256, body);
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    fake = new FakeAssets(server);
    return fake;
  }
  stop(): void {
    this.server.close();
  }

  get live(): FakeDeployment | undefined {
    return this.deployments.at(-1);
  }
  text(path: string, version = this.versions.length): string | undefined {
    const f = this.versions[version - 1]?.files.find((x) => x.path === path);
    return f && this.contents.get(f.sha256)?.toString();
  }
  put(text: string): void {
    this.contents.set(sha(text), Buffer.from(text));
  }
  private find(ref: string): FakeVersion | undefined {
    if (ref === "live") return this.live?.version ? this.versions[this.live.version - 1] : undefined;
    if (ref === "latest") return [...this.versions].reverse().find((v) => !v.on_branch);
    return this.versions.find((v) => String(v.number) === ref || v.name === ref);
  }
  /** Does version `v` build on `x`, or was `x` merged into it? */
  private contains(v: number, x: number): boolean {
    const { based_on, merged } = this.versions[v - 1] ?? {};
    return v === x || [based_on, merged].some((below) => below != null && this.contains(below, x));
  }
  /** The list after a push's changes, or the files that somebody else changed too. */
  private apply(body: any): { base: FakeVersion | undefined; files: AssetFile[]; conflicts: object[] } {
    // From a commit: what is live, and what the commit changed since the last one, as if it was merged.
    const fromLive = body.based_on === "live";
    const base = fromLive ? this.find(String(this.live?.version ?? body.commit_version ?? "latest")) : this.find(String(body.based_on ?? "latest"));
    const last = [...this.deployments].reverse().find((d) => d.commit_version !== undefined)?.commit_version;
    if (fromLive && this.live?.version && body.commit_version !== undefined && body.commit_version !== last) body = { ...body, merge: body.commit_version };
    const list = new Map((base?.files ?? []).map((f) => [f.path, f]));
    const conflicts: object[] = [];
    const own = new Set([...(body.files ?? []), ...(body.removed ?? [])].map((f: { path: string }) => f.path));
    const set = (path: string, was: string | null | undefined, f: AssetFile | undefined) => {
      const now = list.get(path);
      if (was !== undefined && (now?.sha256 ?? null) !== was && now?.sha256 !== f?.sha256) {
        // Who did it: the last version whose list has another content for this path than the one before.
        const at = (v: FakeVersion | undefined) => v?.files.find((x) => x.path === path)?.sha256;
        const by = [...this.versions].reverse().find((v) => at(v) !== at(this.find(String(v.based_on))));
        conflicts.push({ path, change: !now ? "removed" : was ? "changed" : "added", version: by?.number, author: by?.author ?? null, was, now: now ? { sha256: now.sha256, size: now.size } : null, yours: f ? { sha256: f.sha256, size: f.size } : null });
      } else if (f) list.set(path, f);
      else list.delete(path);
    };
    // Takes back what the project gave up in Git, where it is still the same.
    const has = (v: number, x: number) => this.contains(v, x);
    const { version, steps = [] } = (body.lock_history ?? {}) as { version?: number; steps?: { from: number; to: number }[] };
    for (const { from, to } of steps) {
      if (!this.versions[from - 1] || !this.versions[to - 1] || has(to, from) || (version !== undefined && has(version, from))) continue;
      const [a, b] = [from, to].map((v) => new Map(this.versions[v - 1]!.files.map((f) => [f.path, f])));
      for (const path of new Set([...a!.keys(), ...b!.keys()])) {
        const [f, back] = [a!.get(path), b!.get(path)];
        if (back?.sha256 === f?.sha256 || list.get(path)?.sha256 !== f?.sha256) continue;
        if (back) list.set(path, back);
        else list.delete(path);
        const mine = [...(body.files ?? []), ...(body.removed ?? [])].find((x: { path: string }) => x.path === path);
        if (mine?.was !== undefined && mine.was === (f?.sha256 ?? null)) mine.was = back?.sha256 ?? null;
      }
    }
    if (body.merge !== undefined && !(base && has(base.number, Number(body.merge)))) {
      const from = this.find(String(body.merge))!;
      // Where the branch left: the last version of its line that is also below the base.
      const line = (v: FakeVersion | undefined): number[] => (v ? [v.number, ...line(this.find(String(v.based_on)))] : []);
      const below = new Set([...line(base), ...line(base).map((n) => this.find(String(n))!.merged)]);
      const start = fromLive && last !== undefined ? this.find(String(last)) : this.find(String(line(from).find((n) => below.has(n))));
      const [then, there] = [start?.files ?? [], from.files].map((fs) => new Map(fs.map((f) => [f.path, f])));
      for (const path of new Set([...then!.keys(), ...there!.keys()])) {
        const [a, b] = [then!.get(path), there!.get(path)];
        if (a?.sha256 !== b?.sha256 && !own.has(path)) set(path, a?.sha256 ?? null, b);
      }
    }
    for (const folder of body.replace ?? []) for (const path of [...list.keys()]) if (folder === "." || path.startsWith(`${folder}/`)) list.delete(path);
    for (const { path, sha256, size, was } of body.files ?? []) set(path, was, { path, sha256, size });
    for (const { path, was } of body.removed ?? []) set(path, was, undefined);
    return { base, files: [...list.values()].sort((a, b) => (a.path < b.path ? -1 : 1)), conflicts };
  }
  private changedToo = (conflicts: object[]) => this.error(409, "files_changed", { conflict_count: conflicts.length, conflicts: conflicts.slice(0, 1000) });
  posts(path: string): Call[] {
    return this.calls.filter((c) => c.method === "POST" && c.url === path);
  }

  private error(status: number, code: string, details?: unknown): Response {
    return Response.json({ error: { code, message: code, request_id: "req_test", details } }, { status });
  }

  private view(v: FakeVersion) {
    return {
      ...v,
      files: undefined,
      file_count: v.files.length,
      total_bytes: v.files.reduce((n, f) => n + f.size, 0),
      live_in: this.live?.version === v.number ? ["production"] : [],
      created_at: `2026-01-0${v.number}T10:00:00Z`,
    };
  }

  private compare(files: AssetFile[], body: { tags?: Record<string, string[]>; access?: Record<string, unknown> }) {
    const live = this.live;
    const was = new Map((live?.version ? this.versions[live.version - 1]!.files : []).map((f) => [f.path, f.sha256]));
    const now = new Map(files.map((f) => [f.path, f.sha256]));
    const [tags, access] = [body.tags ?? live?.tags ?? {}, body.access ?? live?.access ?? {}];
    const open = files.filter((f) => Object.entries(tags).some(([t, ps]) => access[t] === "players" && ps.some((p) => f.path === p || f.path.startsWith(`${p}/`))));
    const added = files.filter((f) => !was.has(f.path)).length;
    const changed = files.filter((f) => was.has(f.path) && was.get(f.path) !== f.sha256).length;
    const removed = [...was.keys()].filter((p) => !now.has(p)).length;
    const send = files.filter((f) => !this.contents.has(f.sha256));
    const same = JSON.stringify([tags, access]) === JSON.stringify([live?.tags ?? {}, live?.access ?? {}]);
    return {
      environment: "production",
      changed: !live || added + changed + removed > 0 || !same || this.undoes.length > 0,
      live: live ? { id: live.id, version: live.version, created_at: "" } : null,
      files: { total: files.length, added, changed, removed },
      to_send: { files: send.length, bytes: send.reduce((n, f) => n + f.size, 0) },
      access: open.length > 0 ? [{ effect: "opens", files: open.length, examples: open.map((f) => f.path), message: `${open.length} files open to every player` }] : [],
      undoes: this.undoes,
      warnings: Object.entries(tags).flatMap(([t, ps]) => (files.some((f) => ps.some((p) => f.path.startsWith(p))) ? [] : [{ code: "tag_matches_nothing", tag: t, message: `The tag ${t} covers no file` }])),
    };
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (this.offline) throw new TypeError("fetch failed");
    const url = new URL(String(input));
    if (url.origin === "https://storage.test") return new Response(new Uint8Array(this.contents.get(url.pathname.slice(1))!));
    if (url.origin !== API) throw new Error(`unexpected ${url}`);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace(/^\/v1\/platforms\/[^/]+\/assets/, "");
    this.calls.push({ method, url: path, headers: Object.fromEntries(new Headers(init?.headers)), body });
    if (method === "POST" && path === "/versions" && this.loseVersions-- > 0) throw new TypeError("connection reset");
    const storage = () => Response.json({ location: this.location, access_mode: "read_write", quota_bytes: 1e9, used_bytes: 0 });
    if (this.memberKey && (path === "/deployments" || path.startsWith("/game-files") || (path === "/storage" && method === "PUT") || (path === "/versions" && body?.name))) return this.error(403, "forbidden");
    if (path === "/storage" && method === "PUT") {
      this.enabled = true;
      this.location = body.location;
      return storage();
    }
    if (url.pathname.endsWith("/player-groups")) return Response.json({ data: [{ slug: "season-pass", name: "Season pass" }, { slug: "vip", name: "VIP" }], next_cursor: null });
    if (this.serverKey && !path.startsWith("/game-files")) return this.error(403, "forbidden");
    if (path.startsWith("/game-files")) {
      const ref = url.searchParams.get("version") ?? body?.version ?? this.live?.version;
      const v = ref === undefined ? undefined : this.find(String(ref));
      if (!v) return this.error(404, "nothing_live");
      if (path === "/game-files") {
        const from = Number(url.searchParams.get("cursor") ?? 0);
        return Response.json({ version: v.number, data: v.files.slice(from, from + 2).map((f) => ({ ...f, tags: [] })), next_cursor: from + 2 < v.files.length ? String(from + 2) : null });
      }
      const at = (p: string) => v.files.find((f) => f.path === p);
      return Response.json({ version: v.number, next_cursor: null, data: body.paths.map((p: string) => (at(p) ? { ...at(p), url: `https://storage.test/${at(p)!.sha256}`, expires_at: "" } : { path: p, error: { code: "not_found" } })) });
    }
    if (!this.enabled) return this.error(404, "storage_not_enabled");
    if (path === "/storage") return storage();
    if (path === "/contents/uploads") {
      if (body.contents.length < 1 || body.contents.length > 100) return this.error(422, "invalid_request");
      const port = (this.server.address() as AddressInfo).port;
      return Response.json({
        data: body.contents.map((c: { sha256: string; size: number }) => {
          if (this.contents.has(c.sha256)) return { ...c, stored: true, upload: null };
          const key = `/${randomUUID()}`;
          this.links.set(key, c);
          return { ...c, stored: false, upload: { method: "PUT", url: `http://127.0.0.1:${port}${key}`, headers: { "x-amz-checksum-sha256": c.sha256, "content-length": String(c.size) }, expires_at: "" } };
        }),
      });
    }
    if (path === "/contents/complete") {
      return Response.json({
        data: body.sha256.map((s: string) => {
          const got = this.arrived.get(s);
          if (!got) return { sha256: s, stored: false, error: { code: "not_uploaded" } };
          this.contents.set(s, got);
          return { sha256: s, stored: true };
        }),
      });
    }
    if (path === "/contents/downloads") {
      return Response.json({ data: body.sha256.map((s: string) => (this.contents.has(s) ? { sha256: s, size: 1, url: `https://storage.test/${s}`, expires_at: "" } : { sha256: s, error: { code: "not_found" } })) });
    }
    if (path === "/versions" && method === "POST") {
      const { base, files, conflicts } = this.apply(body);
      if (conflicts.length > 0) return this.changedToo(conflicts);
      const missing = files.filter((f) => !this.contents.has(f.sha256));
      if (missing.length > 0) return this.error(409, "contents_missing", { missing_count: missing.length, missing: missing.slice(0, 1000) });
      const same = base && JSON.stringify(base.files) === JSON.stringify(files) && (body.merge === undefined || this.contains(base.number, Number(body.merge)));
      const taken = body.name && this.versions.find((x) => x.name === body.name && !(same && x === base));
      if (taken) return this.error(409, "version_name_taken", { version: taken.number });
      if (same && !(body.name && base.name && base.name !== body.name)) {
        if (body.name) base.name = body.name;
        return Response.json(this.view(base));
      }
      const { branch, commit, message, author, name, merge } = body;
      this.versions.push({ branch, commit, message, author, name, files, merged: merge ?? null, based_on: base?.number ?? null, on_branch: body.based_on !== undefined, number: this.versions.length + 1 });
      return Response.json(this.view(this.versions.at(-1)!), { status: 201 });
    }
    if (path === "/versions") return Response.json({ data: [...this.versions].reverse().slice(0, Number(url.searchParams.get("limit"))).map((v) => this.view(v)), next_cursor: null });
    const files = /^\/versions\/([^/]+)\/files$/.exec(path);
    if (files) {
      const v = this.find(files[1]!);
      if (!v) return this.error(404, "version_not_found");
      // Two per page, to follow cursors.
      const from = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({ data: v.files.slice(from, from + 2).map((f) => ({ ...f, tags: ["base"], who: { kind: "groups", groups: [["a"], ["b", "c"]], text: "a, and b or c" } })), folders: [], next_cursor: from + 2 < v.files.length ? String(from + 2) : null });
    }
    const one = /^\/versions\/([^/]+)$/.exec(path);
    if (one) {
      const v = this.find(one[1]!);
      return v ? Response.json(this.view(v)) : this.error(404, "version_not_found");
    }
    if (path === "/deployments/preview") {
      const { base, files, conflicts } = body.version ? { base: undefined, files: this.versions[body.version - 1]!.files, conflicts: [] } : this.apply(body);
      if (conflicts.length > 0) return this.changedToo(conflicts);
      const same = JSON.stringify(files) === JSON.stringify(base?.files ?? []) && (body.merge === undefined || (base !== undefined && this.contains(base.number, Number(body.merge))));
      const answer = { ...this.compare(files, body), version: body.version ?? (same ? (base?.number ?? null) : null) };
      const before = this.beforeVersion;
      this.beforeVersion = undefined;
      before?.();
      return Response.json(answer);
    }
    if (path === "/deployments") {
      const before = this.beforeDeploy;
      this.beforeDeploy = undefined;
      before?.();
      if (this.live && body.expected_live !== this.live.id) {
        return this.error(409, "live_changed");
      }
      if (this.undoes.length > 0 && !body.undo_changes) return this.error(409, "undoes_changes", { undoes: this.undoes });
      if (this.live?.version === body.version && this.undoes.length === 0 && !this.compare(this.versions[body.version - 1]!.files, body).changed && body.commit_version === this.live?.commit_version) return Response.json(this.live);
      this.undoes = [];
      this.goLive(body);
      return Response.json(this.live, { status: 201 });
    }
    return this.error(404, "not_found", `${method} ${path}`);
  }) as typeof fetch;

  goLive(body: Partial<FakeDeployment> & { version: number }): void {
    this.deployments.push({ tags: this.live?.tags ?? {}, access: this.live?.access ?? {}, ...body, id: `dep${this.deployments.length + 1}` });
  }
}
