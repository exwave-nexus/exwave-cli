import type { Context } from "../context.js";
import { EXIT, UsageError } from "../errors.js";
import { areaHelp, findCommand, isGroup, runCommand } from "./api.js";
import { eosProvider } from "./eos-provider.js";
import { eosToken } from "./eos-token.js";
import { postgresConnect, postgresMongodb } from "./postgres.js";

/**
 * `exwave api <service> [<group>…] <command> …`: one command per developer API operation,
 * plus a few hand-written ones that wrap an operation. `words` starts with the service.
 */
export async function runArea(ctx: Context, words: string[]): Promise<number> {
  const [area] = words;
  // Hand-written: Exwave Auth's player endpoint (not a developer API operation), and the
  // EOS settings, whose set merges flags into the current setting.
  if (area === "auth" && words[1] === "tokens" && words[2] === "eos") return await eosToken(ctx, words.slice(3));
  if (area === "auth" && words[1] === "providers" && words[2] === "eos") return await eosProvider(ctx, words.slice(3));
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
