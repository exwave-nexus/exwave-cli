import { describe, expect, it } from "vitest";
import {
  createLogger,
  defineFunction,
  encodePlayerHeader,
  HttpError,
  json,
  parsePlayerHeader,
  type Player,
} from "../src/index.js";
import { database } from "../src/db.js";

const player: Player = {
  id: "managed:11111111-1111-1111-1111-111111111111:42",
  method: "managed",
  platformId: "11111111-1111-1111-1111-111111111111",
  anonymous: false,
  claims: { sub: "managed:11111111-1111-1111-1111-111111111111:42", name: "Zoé 🎮" },
};

function request(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/", { headers });
}

describe("player header", () => {
  it("round-trips, including non-ASCII claims", () => {
    expect(parsePlayerHeader(encodePlayerHeader(player))).toEqual(player);
  });
  it("is null when absent", () => {
    expect(parsePlayerHeader(null)).toBeNull();
  });
  it("rejects garbage", () => {
    expect(() => parsePlayerHeader("not-json")).toThrow(/Malformed/);
  });
});

describe("logger", () => {
  it("writes one JSON line per entry with merged attributes", () => {
    const lines: string[] = [];
    const log = createLogger({ request_id: "req_1" }, (l) => lines.push(l), () => 1000);
    log.with({ match_id: "m-42" }).warn("low balance", { coins: 3, skip: undefined });
    expect(JSON.parse(lines[0]!)).toEqual({
      _exwave: 1,
      level: "warn",
      message: "low balance",
      time: 1000,
      attributes: { request_id: "req_1", match_id: "m-42", coins: 3 },
    });
  });
});

describe("defineFunction", () => {
  const env = (vars: Record<string, string>) => (k: string) => vars[k];

  it("builds ctx from the main worker's headers and env", async () => {
    const fn = defineFunction(
      (_req, ctx) =>
        json({
          player: ctx.player?.id ?? null,
          platform: ctx.platformId,
          fn: ctx.functionName,
          dep: ctx.deploymentId,
          req: ctx.requestId,
          secret: ctx.env.get("STEAM_KEY"),
        }),
      { serve: false },
    );
    const res = await fn.fetch(
      request({
        "x-exwave-player": encodePlayerHeader(player),
        "x-exwave-platform-id": player.platformId,
        "x-exwave-function": "grant-reward",
        "x-exwave-deployment": "dep_1",
        "x-exwave-request-id": "req_abc",
      }),
      { env: env({ STEAM_KEY: "s3cret" }), logSink: () => {} },
    );
    expect(await res.json()).toEqual({
      player: player.id,
      platform: player.platformId,
      fn: "grant-reward",
      dep: "dep_1",
      req: "req_abc",
      secret: "s3cret",
    });
  });

  it("answers 401 when requirePlayer has no player", async () => {
    const fn = defineFunction((_req, ctx) => json(ctx.requirePlayer()), { serve: false });
    const res = await fn.fetch(request(), { env: env({}), logSink: () => {} });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
  });

  it("maps HttpError and hides unexpected errors, logging them", async () => {
    const lines: string[] = [];
    const teapot = defineFunction(() => {
      throw new HttpError(418, "teapot", "short and stout");
    }, { serve: false });
    expect((await teapot.fetch(request(), { logSink: (l) => lines.push(l) })).status).toBe(418);
    expect(lines).toHaveLength(0);

    const boom = defineFunction(() => {
      throw new Error("db password is hunter2");
    }, { serve: false });
    const res = await boom.fetch(request({ "x-exwave-request-id": "req_x" }), { logSink: (l) => lines.push(l) });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("hunter2");
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "error", attributes: { request_id: "req_x" } });
  });

  it("env.require names the missing key", async () => {
    const fn = defineFunction((_req, ctx) => json(ctx.env.require("NOPE")), { serve: false });
    const lines: string[] = [];
    const res = await fn.fetch(request(), { env: env({}), logSink: (l) => lines.push(l) });
    expect(res.status).toBe(500);
    expect(lines[0]).toContain("NOPE");
  });
});

describe("database", () => {
  it("explains a missing database", () => {
    expect(() => database({ env: () => undefined })).toThrow(/no Exwave PostgreSQL database/);
  });
});
