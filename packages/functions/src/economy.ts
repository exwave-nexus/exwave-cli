import { type EnvSource, defaultEnvSource } from "./env.js";
import { HttpError } from "./errors.js";
import { base64UrlDecode } from "./player.js";

/** Signed by Exwave for each call. It names the game, the function and the player. */
export const ECONOMY_PASS_HEADER = "x-exwave-economy-pass";

/** How many of each coin or item, by key: `{ gold: 50, "iron-sword": 1 }`. */
export type Things = Record<string, number>;

export interface ChangeInput {
  /** Whose wallet. The player who called the function, if you leave it out. */
  player?: string;
  /** What the player pays. */
  take?: Things;
  /** What the player gets. */
  give?: Things;
  /** Short, and the same each time, such as `quest 12`. The function's name, if you leave it out. */
  reason?: string;
  /** For your team. Players never see it. */
  note?: string;
  /** The id of an older change that this one corrects. */
  corrects?: string;
  /**
   * A function to call once the change is safe, such as one that sends an email.
   * It is called again until it succeeds, for three days. Write it with `defineEvent`.
   */
  event?: { call: string; data?: unknown };
  /**
   * The same id counts once, forever. Without it, this call of the function
   * counts once, however often the game sends it again. Choose your own id for
   * something that a player can get once, such as `marie-quest-12`.
   */
  id?: string;
}

export interface Change {
  id: string;
  at: string;
  kind: "adjust" | "trade" | "paid" | "take_back" | "dispute_won";
  reason: string;
  give: Things;
  take: Things;
  /** What the player had of these things right after. */
  totals: Things;
  other_player: string | null;
  note: string | null;
  corrects: string | null;
}

export interface Holding {
  /** Can be spent and traded. */
  free: number;
  /** Bought with real money. Can be spent, can't be traded yet. */
  waiting: number;
  /** Taken back after a refund, but already spent. */
  owed: number;
  lots: { number: number; until: string }[];
}

export interface Wallet {
  player: string;
  trading_stopped: boolean;
  /** By the key of the thing. Things they never had are left out. */
  wallet: Record<string, Holding>;
}

export interface TradeInput {
  /** Who proposes. The player who called the function, if you leave it out. */
  from?: string;
  to: string;
  /** What `from` gives. */
  give?: Things;
  /** What `from` gets. */
  get?: Things;
  /** See `ChangeInput.id`. */
  id?: string;
}

export interface Trade {
  id: string;
  from: string | null;
  to: string | null;
  give: Things;
  get: Things;
  state: "open" | "accepted" | "cancelled" | "expired";
  expires_at: string;
}

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface PageInput {
  player?: string;
  limit?: number;
  cursor?: string;
}

/** Coins, items and trades of your game. */
export interface Economy {
  /** Takes and gives in one step: both happen, or neither. */
  change(input: ChangeInput): Promise<Change>;
  /** What a player has: the one who called the function, if you leave it out. */
  getWallet(player?: string): Promise<Wallet>;
  /** The newest first. */
  getChanges(input?: PageInput & { thing?: string }): Promise<Page<Change>>;
  /** The open trades of a player. */
  getTrades(input?: PageInput): Promise<Page<Trade>>;
  proposeTrade(input: TradeInput): Promise<Trade>;
  /** Accepts for the player who called the function, or for `player`. */
  acceptTrade(trade: string, player?: string): Promise<Change>;
  cancelTrade(trade: string, player?: string): Promise<Trade>;
}

/**
 * The economy refused, and nothing changed. `code` says why, such as `not_enough`.
 * If your function doesn't catch it, the game gets the same status and code.
 */
export class EconomyError extends HttpError {
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(status, code, message);
    this.name = "EconomyError";
    this.details = details;
  }
}

export interface EconomyOptions {
  pass: string | null;
  platformId: string;
  functionName: string;
  env?: EnvSource;
}

const WAITS = [100, 400];

/** Who the pass names: the caller, or the player of an event. The economy checks its signature. */
function playerOf(pass: string | null): string | undefined {
  const payload = pass?.replace(/^exf_/, "").split(".")[0];
  if (!payload) return undefined;
  return (JSON.parse(base64UrlDecode(payload)) as { player?: string | null }).player ?? undefined;
}

/** A forgotten price must not become a free sword. */
function checkThings(input: object, sides: string[]): void {
  for (const side of sides) {
    if (!(side in input)) continue;
    const things = (input as Record<string, unknown>)[side];
    if (things === null || typeof things !== "object" || Array.isArray(things)) {
      throw new TypeError(`\`${side}\` must be an object such as { gold: 50 }. Leave it out if there is nothing.`);
    }
    for (const [thing, number] of Object.entries(things)) {
      if (!Number.isSafeInteger(number) || number < 1) {
        throw new TypeError(`\`${side}.${thing}\` must be a whole number above 0, not ${String(number)}.`);
      }
    }
  }
}

export function createEconomy(options: EconomyOptions): Economy {
  const { pass, platformId, functionName } = options;
  const api = ((options.env ?? defaultEnvSource)("EXWAVE_API_URL") || "https://api.exwave.net").replace(/\/+$/, "");
  let withoutId = 0;

  async function send<T>(method: string, path: string[], body?: unknown, id?: string): Promise<T> {
    if (!pass) throw new Error("ctx.economy only works in a function that runs on Exwave.");
    const url = `${api}/v1/platforms/${platformId}/economy/${path.join("/")}`;
    const headers: Record<string, string> = { authorization: `Bearer ${pass}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (id !== undefined) headers["idempotency-key"] = id;
    // Asking again is safe: the economy counts each request once.
    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      try {
        const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const answer = (await res.json()) as T & { error?: { code?: string; message?: string; details?: object } };
        if (res.ok) return answer;
        const { code = "economy_error", message = "The economy refused.", details } = answer.error ?? {};
        failure = new EconomyError(res.status, code, message, { ...details });
        if (res.status < 500) throw failure;
      } catch (err) {
        if (err instanceof EconomyError && err.status < 500) throw err;
        failure ??= err;
      }
      const wait = WAITS[attempt];
      if (wait === undefined) {
        if (failure instanceof EconomyError) throw failure;
        throw new EconomyError(503, "unavailable", `The economy didn't answer: ${String(failure)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  function who(player: string | undefined, name = "player"): string {
    const found = player ?? playerOf(pass);
    if (!found) throw new Error(`No player called this function. Say which one with \`${name}\`.`);
    return encodeURIComponent(found);
  }

  /** Two requests of one call would get the same id, so only one can go without. */
  function checkId(id: string | undefined): void {
    if (id !== undefined) return;
    withoutId++;
    if (withoutId > 1) {
      throw new Error("This call already made a change without an `id`. Give each further one its own `id`.");
    }
  }

  const page = (input: Record<string, string | number | undefined>): string => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value));
    return query.size > 0 ? `?${query}` : "";
  };

  return {
    async change({ player, id, ...input }) {
      checkThings(input, ["take", "give"]);
      const path = ["players", who(player), "changes"];
      checkId(id);
      return await send("POST", path, { reason: functionName, ...input }, id);
    },
    async getWallet(player) {
      return await send("GET", ["players", who(player)]);
    },
    async getChanges({ player, ...rest } = {}) {
      return await send("GET", ["players", who(player), `changes${page(rest)}`]);
    },
    async getTrades({ player, ...rest } = {}) {
      return await send("GET", ["players", who(player), `trades${page(rest)}`]);
    },
    async proposeTrade({ from, id, ...input }) {
      checkThings(input, ["give", "get"]);
      const path = ["players", who(from, "from"), "trades"];
      checkId(id);
      return await send("POST", path, input, id);
    },
    async acceptTrade(trade, player) {
      return await send("POST", ["players", who(player), "trades", encodeURIComponent(trade), "accept"]);
    },
    async cancelTrade(trade, player) {
      return await send("POST", ["players", who(player), "trades", encodeURIComponent(trade), "cancel"]);
    },
  };
}
