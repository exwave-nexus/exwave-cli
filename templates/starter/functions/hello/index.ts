import { defineFunction, HttpError, json } from "npm:@exwave-nexus/functions@^0.1";

// Called at https://functions-prod.exwave.net/<platform>/hello
// Locally: exwave functions serve, then curl localhost:9000/hello
export default defineFunction(async (req, ctx) => {
  if (req.method !== "GET" && req.method !== "POST") {
    throw new HttpError(405, "method_not_allowed", "Use GET or POST.");
  }

  // ctx.player is the player whose access token Exwave verified, or null.
  const player = ctx.player;
  ctx.log.info("hello called", { player: player?.id ?? "anonymous" });

  return json({
    message: player ? `Hello, ${player.id}!` : "Hello, anonymous player!",
    requestId: ctx.requestId,
  });
});
