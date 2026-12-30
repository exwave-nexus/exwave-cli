import type { Account } from "./accounts.js";
import type { Config } from "./config.js";
import type { Context } from "./context.js";
import { CliError, EXIT, UsageError } from "./errors.js";
import type { GameEnvironment } from "./nexus.js";
import { writeProjectEnv } from "./project.js";
import { ui } from "./ui/print.js";

/** Production is the game itself. Every game has it. */
export const PRODUCTION = "production";

export const isProduction = (config: Config): boolean => config.envName === undefined || config.envName === PRODUCTION;

export const names = (envs: GameEnvironment[]): string => envs.map((e) => e.name).join(", ");

/** The environment with this name, or an error that says which there are. */
export function environmentNamed(envs: GameEnvironment[], name: string, game: string, from?: string): GameEnvironment {
  const found = envs.find((e) => e.name === name);
  const said = from && from !== "--env" ? ` (from ${from})` : "";
  if (!found) {
    throw new CliError(
      `${game} has no environment ${name}${said}. It has: ${names(envs)}. ${from === "exwave use" ? "Choose another with: exwave use" : `Create it with: exwave env create ${name}`}`,
      EXIT.notFound,
    );
  }
  if (found.state === "deleting") throw new CliError(`${name}${said} is being deleted.`, EXIT.conflict);
  return found;
}

/**
 * The environment when nobody named one. A game with production only: production. On a
 * build machine nothing is assumed. On a computer: the only one besides production, or a
 * question whose answer is kept for this folder.
 */
export async function chooseEnvironment(ctx: Context, config: Config, all: GameEnvironment[], game: string, account: Account): Promise<GameEnvironment> {
  const envs = all.filter((e) => e.state === "active");
  if (envs.length === 1) return envs[0]!;
  if (envs.length === 0) throw new CliError(`${game} has no environment you can use.`, EXIT.notFound);
  const several = `${game} has several environments (${names(envs)})`;
  if (ctx.env.CI) throw new UsageError(`${several}. Say which one with --env <name>, or set EXWAVE_ENV.`);
  const others = envs.filter((e) => !e.isProduction);
  if (others.length === 1) return others[0]!;
  if (!ctx.prompt) throw new UsageError(`${several}. Say which one with --env <name>, or choose one for this folder with exwave use <name>.`);
  const chosen = await pickEnvironment(ctx, envs);
  if (config.project && config.gameFrom === "project") {
    writeProjectEnv(ctx.cwd, { organization: (await account.organization()).slug, environment: chosen.name });
    ui(ctx.out).line(`This folder uses ${chosen.name} from now on. Change it with exwave use, or name another once with --env.`);
  }
  return chosen;
}

/** The others first: production is the last to be chosen by mistake. */
export async function pickEnvironment(ctx: Context, envs: GameEnvironment[]): Promise<GameEnvironment> {
  const items = [...envs.filter((e) => !e.isProduction), ...envs.filter((e) => e.isProduction)];
  return items[await ctx.prompt!.select("Which environment?", items.map((e) => ({ label: e.name, hint: e.slug })))]!;
}

/** Until Asset Storage shares one set of versions between a game's environments. */
export function assertAssetsEnvironment(config: Config, instead = "Use --env production."): void {
  if (config.gameFrom === "envs" || isProduction(config)) return;
  throw new CliError(`Assets are only in production for now, and this is ${config.envName}. ${instead}`, EXIT.usage);
}

