import { randomUUID } from "node:crypto";
import { CliError, EXIT } from "./errors.js";
import { authHeaders, errorFromResponse, type Fetch, unreachable } from "./http.js";
import { type Operation, operation } from "./operations.js";

export interface CallInput {
  /** Values for the operation's `{path}` parameters. */
  path?: Record<string, string>;
  query?: Record<string, string | string[] | undefined>;
  headers?: Record<string, string>;
  /** A JSON value, or raw bytes with `contentType`. */
  body?: unknown;
  contentType?: string;
  signal?: AbortSignal;
}

/** What an operation answered: JSON, text, or bytes (PDFs, images). */
export interface CallResult {
  status: number;
  contentType: string;
  json?: unknown;
  text?: string;
  bytes?: Uint8Array;
  /** For `text/event-stream` answers, the open stream. */
  stream?: ReadableStream<Uint8Array>;
  requestId?: string;
}

/**
 * The client for https://api.exwave.net. Every service (Nexus, Functions, Logs, Auth,
 * Asset Storage) is reached through it, with one `exn_` key as a bearer token.
 */
/**
 * Tries again while Exwave does not answer, or answers that this key made too many requests.
 * For calls that are safe to repeat.
 */
export async function whenAvailable<T>(sleep: (ms: number) => Promise<void>, work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof CliError) || attempt === 4) throw e;
      // A key may make a number of requests per minute, so this wait is at most about a minute.
      if (e.exitCode === EXIT.rateLimited && (e.retryAfter ?? 0) <= 60) await sleep((e.retryAfter ?? 10) * 1000);
      else if (e.exitCode === EXIT.unavailable) await sleep(1000 * 2 ** (attempt - 1));
      else throw e;
    }
  }
}

export class ApiClient {
  constructor(
    readonly baseUrl: string,
    /** A key, or for a token that lives a few minutes only, what gives a fresh one. */
    private readonly key: string | (() => Promise<string>),
    private readonly fetchImpl: Fetch,
    /** Added to 401 errors: how to get a fresh credential. */
    private readonly onUnauthorized = "Run: exwave login",
  ) {}

  url(op: Operation, input: CallInput): string {
    let path = op.path;
    for (const p of op.pathParams) {
      const v = input.path?.[p.name];
      if (v === undefined || v === "") throw new CliError(`Missing ${p.name} for ${op.id}.`, EXIT.usage);
      path = path.replace(`{${p.name}}`, encodeURIComponent(v));
    }
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(input.query ?? {})) {
      if (v === undefined) continue;
      for (const item of Array.isArray(v) ? v : [v]) q.append(k, item);
    }
    const qs = q.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
  }

  /** Calls one operation by its operationId. Fails with a CliError on any non-2xx answer. */
  async call(opOrId: Operation | string, input: CallInput = {}, what?: string): Promise<CallResult> {
    const op = typeof opOrId === "string" ? operation(opOrId) : opOrId;
    const label = what ?? op.summary ?? op.id;
    const url = this.url(op, input);
    const headers: Record<string, string> = { ...authHeaders(typeof this.key === "string" ? this.key : await this.key()), ...input.headers };
    if (op.headers.some((h) => h.name.toLowerCase() === "idempotency-key") && !Object.keys(headers).some((h) => h.toLowerCase() === "idempotency-key")) {
      headers["Idempotency-Key"] = randomUUID();
    }
    let body: BodyInit | undefined;
    if (input.body !== undefined) {
      if (input.contentType && input.contentType !== "application/json") {
        body = input.body as BodyInit;
        headers["content-type"] = input.contentType;
      } else {
        body = JSON.stringify(input.body);
        headers["content-type"] = "application/json";
      }
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: op.method, headers, body, signal: input.signal });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw unreachable(label, url, e);
    }
    if (!res.ok) {
      const err = await errorFromResponse(res, label);
      if (res.status === 401) err.message = `${err.message} ${this.onUnauthorized}`;
      throw err;
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const result: CallResult = { status: res.status, contentType, requestId: res.headers.get("x-request-id") ?? undefined };
    if (res.status === 204) return result;
    if (contentType === "text/event-stream") {
      result.stream = res.body ?? undefined;
      return result;
    }
    if (contentType === "application/json" || contentType.endsWith("+json")) {
      const text = await res.text();
      result.json = text ? JSON.parse(text) : undefined;
    } else if (contentType.startsWith("text/")) {
      result.text = await res.text();
    } else {
      result.bytes = new Uint8Array(await res.arrayBuffer());
      if (result.bytes.byteLength === 0) result.bytes = undefined;
    }
    return result;
  }

  /** Calls an operation and returns its JSON body. */
  async json<T>(opOrId: Operation | string, input: CallInput = {}, what?: string): Promise<T> {
    return (await this.call(opOrId, input, what)).json as T;
  }

  /** Every item of a `{data, next_cursor}` list, following cursors (up to `max` items). */
  async all<T>(opOrId: Operation | string, input: CallInput = {}, what?: string, max = Number.POSITIVE_INFINITY): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await this.json<{ data: T[]; next_cursor?: string | null }>(
        opOrId,
        { ...input, query: { ...input.query, ...(cursor ? { cursor } : {}) } },
        what,
      );
      items.push(...(page?.data ?? []));
      cursor = page?.next_cursor;
    } while (cursor && items.length < max);
    return items;
  }
}
