import { afterEach, describe, expect, it, vi } from "vitest";
import { defineEvent, defineFunction, EconomyError, type Context, type ExwaveFunction, json } from "../src/index.js";
import { base64UrlEncode } from "../src/player.js";

const game = "11111111-1111-1111-1111-111111111111";
const pass = (player: string | null) => `${base64UrlEncode(JSON.stringify({ player }))}.signature`;

interface Sent {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

/** Answers in order, the last one again and again, and keeps what was sent. */
function economy(...answers: (Response | Error)[]): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ method: init.method!, url, headers: new Headers(init.headers), body });
    const answer = answers[Math.min(sent.length, answers.length) - 1]!;
    if (answer instanceof Error) throw answer;
    return answer.clone();
  });
  return sent;
}

const refusal = (status: number, code: string) => json({ error: { code, message: "No.", details: { a: 1 } } }, { status });
const lines: string[] = [];
const options = { env: (k: string) => (k === "EXWAVE_API_URL" ? "https://api.test/" : undefined), logSink: (l: string) => lines.push(l) };

function call(fn: ExwaveFunction, headers: Record<string, string> = {}, body?: unknown): Promise<Response> {
  return fn.fetch(
    new Request("http://localhost/", {
      method: "POST",
      headers: {
        "x-exwave-platform-id": game,
        "x-exwave-function": "buy-sword",
        "x-exwave-economy-pass": pass("managed:a/b"),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    options,
  );
}
const run = (use: (ctx: Context) => Promise<unknown>, headers?: Record<string, string>) =>
  call(defineFunction(async (_req, ctx) => json(await use(ctx)), { serve: false }), headers);

afterEach(() => {
  vi.unstubAllGlobals();
  lines.length = 0;
});

describe("ctx.economy", () => {
  it("changes the wallet of the player who called, with the pass", async () => {
    const sent = economy(json({ id: "1" }));
    const res = await run((ctx) => ctx.economy.change({ take: { gold: 50 }, give: { "iron-sword": 1 }, event: { call: "receipt" } }));
    expect(await res.json()).toEqual({ id: "1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://api.test/v1/platforms/${game}/economy/players/managed%3Aa%2Fb/changes`);
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${pass("managed:a/b")}`);
    expect(sent[0]!.headers.has("idempotency-key")).toBe(false);
    expect(sent[0]!.body).toEqual({ reason: "buy-sword", take: { gold: 50 }, give: { "iron-sword": 1 }, event: { call: "receipt" } });
  });

  it("asks again with the same request when no answer comes", async () => {
    const sent = economy(new TypeError("connection lost"), refusal(503, "try_again"), json({ id: "1" }));
    const res = await run((ctx) => ctx.economy.change({ player: "managed:7", give: { gold: 1 }, id: "quest-12" }));
    expect(res.status).toBe(200);
    expect(sent.map((s) => [s.headers.get("idempotency-key"), s.body])).toEqual(
      Array(3).fill(["quest-12", { reason: "buy-sword", give: { gold: 1 } }]),
    );
  });

  it("gives up after three times", async () => {
    const sent = economy(new TypeError("connection lost"));
    const res = await run((ctx) => ctx.economy.getWallet());
    expect([res.status, sent.length]).toEqual([503, 3]);
  });

  it("gives the refusal to the game, and to the code that catches it", async () => {
    const sent = economy(refusal(409, "not_enough"));
    const res = await run((ctx) => ctx.economy.change({ take: { gold: 50 } }));
    expect([res.status, await res.json()]).toEqual([409, { error: "not_enough", message: "No." }]);
    expect(sent).toHaveLength(1);
    const caught = await run((ctx) =>
      ctx.economy.change({ take: { gold: 50 } }).catch((e: EconomyError) => ({ code: e.code, details: e.details })),
    );
    expect(await caught.json()).toEqual({ code: "not_enough", details: { a: 1 } });
  });

  it.each([
    ["a forgotten price", { take: { gold: undefined }, give: { sword: 1 } }],
    ["a forgotten side", { take: undefined, give: { sword: 1 } }],
    ["half a coin", { take: { gold: 0.5 } }],
    ["nothing", { take: { gold: 0 } }],
    ["a negative price", { take: { gold: -5 } }],
    ["text", { take: { gold: "5" } }],
  ])("sends nothing for %s", async (_name, input) => {
    const sent = economy(json({}));
    const res = await run((ctx) => ctx.economy.change(input as never));
    expect([res.status, sent.length]).toEqual([500, 0]);
    expect(lines[0]).toMatch(/take/);
  });

  it("refuses a second change without its own id", async () => {
    const sent = economy(json({ id: "1" }));
    const res = await run(async (ctx) => {
      await ctx.economy.change({ give: { gold: 1 } });
      await ctx.economy.change({ give: { gold: 2 }, id: "second" });
      await ctx.economy.proposeTrade({ to: "managed:9", give: { gold: 1 } });
    });
    expect([res.status, sent.length]).toEqual([500, 2]);
    expect(lines[0]).toMatch(/own `id`/);
  });

  it("asks which player when nobody called", async () => {
    economy(json({}));
    const res = await run((ctx) => ctx.economy.getWallet(), { "x-exwave-economy-pass": pass(null) });
    expect(res.status).toBe(500);
    expect(lines[0]).toMatch(/`player`/);
  });

  it("reaches the other addresses", async () => {
    const sent = economy(json({}));
    await run(async (ctx) => {
      await ctx.economy.getWallet("managed:7");
      await ctx.economy.getChanges({ thing: "gold", limit: 5 });
      await ctx.economy.getTrades();
      await ctx.economy.proposeTrade({ to: "managed:9", give: { gold: 1 }, get: { hat: 1 } });
      await ctx.economy.acceptTrade("t-1", "managed:9");
      await ctx.economy.cancelTrade("t-1");
      return 1;
    });
    const base = `https://api.test/v1/platforms/${game}/economy/players/`;
    expect(sent.map((s) => `${s.method} ${s.url.replace(base, "")}`)).toEqual([
      "GET managed%3A7",
      "GET managed%3Aa%2Fb/changes?thing=gold&limit=5",
      "GET managed%3Aa%2Fb/trades",
      "POST managed%3Aa%2Fb/trades",
      "POST managed%3A9/trades/t-1/accept",
      "POST managed%3Aa%2Fb/trades/t-1/cancel",
    ]);
    expect(sent[3]!.body).toEqual({ to: "managed:9", give: { gold: 1 }, get: { hat: 1 } });
  });

  it("hides the pass from the function, and keeps the rest of the request", async () => {
    const fn = defineFunction(async (req) => json([[...req.headers.keys()].includes("x-exwave-economy-pass"), await req.json()]), {
      serve: false,
    });
    expect(await (await call(fn, {}, { a: 1 })).json()).toEqual([false, { a: 1 }]);
  });

  it("explains itself outside Exwave", async () => {
    const res = await defineFunction(async (_req, ctx) => json(await ctx.economy.getWallet("managed:1")), { serve: false }).fetch(
      new Request("http://localhost/"),
      options,
    );
    expect(res.status).toBe(500);
    expect(lines[0]).toMatch(/runs on Exwave/);
  });
});

describe("defineEvent", () => {
  const body = { id: "e-1", data: { item: "hat" }, player: "managed:7", change_id: "12", created_at: "2026-12-30T10:00:00Z", attempt: 2 };

  it("gives the event, and its player to ctx.economy", async () => {
    const sent = economy(json({ id: "13" }));
    let seen: unknown;
    const fn = defineEvent<{ item: string }>(
      async (event, ctx) => {
        seen = event;
        await ctx.economy.change({ give: { [event.data.item]: 1 } });
      },
      { serve: false },
    );
    const res = await call(fn, { "x-exwave-economy-event": "e-1", "x-exwave-economy-pass": pass("managed:7") }, body);
    expect(res.status).toBe(204);
    expect(seen).toEqual({
      id: "e-1",
      data: { item: "hat" },
      player: "managed:7",
      changeId: "12",
      createdAt: "2026-12-30T10:00:00Z",
      attempt: 2,
    });
    expect(sent[0]!.url).toContain("/players/managed%3A7/changes");
  });

  it("fails when the handler throws, so that it runs again", async () => {
    const fn = defineEvent(() => Promise.reject(new Error("mail server down")), { serve: false });
    expect((await call(fn, { "x-exwave-economy-event": "e-1" }, body)).status).toBe(500);
  });

  it("refuses everybody else", async () => {
    const handler = vi.fn();
    const res = await call(defineEvent(handler, { serve: false }), {}, body);
    expect([res.status, handler.mock.calls.length]).toEqual([403, 0]);
  });
});
