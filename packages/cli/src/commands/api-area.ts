import type { Context } from "../context.js";
import { EXIT, UsageError } from "../errors.js";
import { areaHelp, findCommand, isGroup, runCommand } from "./api.js";
import { eosProvider } from "./eos-provider.js";
import { eosToken } from "./eos-token.js";
import { metaProvider, steamProvider } from "./external-provider.js";
import { metaToken, steamToken } from "./external-token.js";
import { postgresConnect, postgresMongodb } from "./postgres.js";

const SIGN_IN_COMMANDS: Record<string, (ctx: Context, argv: string[]) => Promise<number>> = {
  "tokens eos": eosToken,
  "tokens steam": steamToken,
  "tokens meta": metaToken,
  "providers eos": eosProvider,
  "providers steam": steamProvider,
  "providers meta": metaProvider,
};

/**
 * `exwave api <service> [<group>…] <command> …`: one command per developer API operation,
 * plus a few hand-written ones that wrap an operation. `words` starts with the service.
 */
export async function runArea(ctx: Context, words: string[]): Promise<number> {
  const [area] = words;
  // Hand-written: Exwave Auth's player endpoints (not developer API operations), and the
  // sign-in providers' settings, whose set merges flags into the current setting.
  if (area === "auth" && words.length > 2) {
    const command = SIGN_IN_COMMANDS[`${words[1]} ${words[2]}`];
    if (command) return await command(ctx, words.slice(3));
  }
  // Hand-written: psql or mongosh in this terminal, and MongoDB compatible with its restart prompt.
  if (area === "postgres" && words[1] === "connect") return await postgresConnect(ctx, words.slice(2));
  if (area === "postgres" && words[1] === "mongodb") return await postgresMongodb(ctx, words.slice(2));

  const positional = words.filter((w) => !w.startsWith("-"));
  const helpAsked = words.some((w) => w === "--help" || w === "-h");
  // The deepest group named, for help: `auth players --help` → auth players.
  let group = [area!];
  while (positional.length > group.length && isGroup([...group, positional[group.length]!])) {
    group = [...group, positional[group.length]!];
  }
  const found = findCommand(words);
  if (found && found.entry.words.length >= group.length) return await runCommand(ctx, found.entry, found.rest);
  if (positional.length === group.length && (helpAsked || words.length === group.length)) {
    ctx.out.out(areaHelp(group));
    return EXIT.ok;
  }
  throw new UsageError(`Unknown command "exwave api ${positional.slice(0, group.length + 1).join(" ")}". See: exwave api ${group.join(" ")} --help`);
}
