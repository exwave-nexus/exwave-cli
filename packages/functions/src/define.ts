import { type ContextOptions, createContext } from "./context.js";
import { HttpError } from "./errors.js";
import { toErrorResponse } from "./response.js";
import type { Handler } from "./types.js";

declare const Deno: { serve?: (handler: (req: Request) => Promise<Response>) => unknown } | undefined;

export interface ExwaveFunction {
  /** Runs the handler for one request: builds ctx, catches errors, logs them. Used by tests and `exwave functions serve`. */
  fetch(request: Request, options?: ContextOptions): Promise<Response>;
}

export interface DefineOptions {
  /** Call Deno.serve automatically (default true). Set false in tests. */
  serve?: boolean;
}

/**
 * Declares an Exwave Function. Use it as the default export of your function's `index.ts`:
 *
 * ```ts
 * export default defineFunction(async (req, ctx) => json({ hello: ctx.player?.id ?? "anonymous" }));
 * ```
 */
export function defineFunction(handler: Handler, options: DefineOptions = {}): ExwaveFunction {
  const fn: ExwaveFunction = {
    async fetch(request, contextOptions) {
      const ctx = createContext(request, contextOptions);
      try {
        return await handler(request, ctx);
      } catch (err) {
        if (!(err instanceof HttpError) || err.status >= 500) {
          ctx.log.error(err instanceof Error ? err.message : String(err), {
            error: err instanceof Error ? err.name : "unknown",
            stack: err instanceof Error ? err.stack : undefined,
          });
        }
        return toErrorResponse(err);
      }
    },
  };
  if (options.serve !== false && typeof Deno !== "undefined" && typeof Deno.serve === "function") {
    Deno.serve((req) => fn.fetch(req));
  }
  return fn;
}
