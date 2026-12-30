import { type DefineOptions, defineFunction, type ExwaveFunction } from "./define.js";
import { HttpError } from "./errors.js";
import type { Context } from "./types.js";

/** Set by Exwave when the economy calls a function. A caller can't send it. */
export const ECONOMY_EVENT_HEADER = "x-exwave-economy-event";

export interface EconomyEvent<Data = unknown> {
  /** The same each time this event runs. Save it when you are done, to do the work once. */
  id: string;
  /** What `ctx.economy.change` gave as `event.data`. */
  data: Data;
  /** The player of the change. `ctx.economy` uses them too. */
  player: string;
  /** The change that asked for this event. */
  changeId: string;
  /** When the change happened. */
  createdAt: string;
  /** 1 the first time. */
  attempt: number;
}

export type EventHandler<Data> = (event: EconomyEvent<Data>, ctx: Context) => unknown;

/**
 * Declares a function that runs after a change of the economy, named by `event.call`:
 *
 * ```ts
 * export default defineEvent<{ item: string }>(async (event, ctx) => {
 *   await sendEmail(event.player, `You bought ${event.data.item}`);
 * });
 * ```
 *
 * If it throws, it runs again: after 10 seconds, a minute, 10 minutes, then each
 * hour for three days. It can also run twice when its answer gets lost, always
 * with the same `event.id`. A change that it makes with `ctx.economy` counts once.
 *
 * Nobody else can call this function.
 */
export function defineEvent<Data = unknown>(handler: EventHandler<Data>, options: DefineOptions = {}): ExwaveFunction {
  return defineFunction(async (request, ctx) => {
    const id = request.headers.get(ECONOMY_EVENT_HEADER);
    if (!id) throw new HttpError(403, "events_only", "Only an event of the economy can call this function.");
    const body = (await request.json()) as {
      data: Data;
      player: string;
      change_id: string;
      created_at: string;
      attempt: number;
    };
    const answer = await handler(
      {
        id,
        data: body.data,
        player: body.player,
        changeId: body.change_id,
        createdAt: body.created_at,
        attempt: body.attempt,
      },
      ctx,
    );
    return answer instanceof Response ? answer : new Response(null, { status: 204 });
  }, options);
}
