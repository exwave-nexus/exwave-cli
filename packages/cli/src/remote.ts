import { type Account, accounts, choose, forEachAccount } from "./accounts.js";
import { type Config, PROJECT_FILE } from "./config.js";
import { UUID } from "./constants.js";
import type { Context } from "./context.js";
import { chooseEnvironment, environmentNamed, PRODUCTION } from "./environments.js";
import { CliError, EXIT, UsageError } from "./errors.js";
import type { GameEnvironment, PlatformSummary } from "./nexus.js";
import { readProjectEnv } from "./project.js";
import { ui } from "./ui/print.js";

export interface PlatformFlags {
  platform?: string;
  env?: string;
  org?: string;
}

export interface FoundPlatform {
  platform: PlatformSummary;
  account?: Account;
  /** Set when the address was an environment's own, such as `boss-rush--dev`. */
  environment?: GameEnvironment;
}

/**
 * Finds a game by its slug or ID, or an environment by its own (`boss-rush--dev`), among
 * the caller's organizations. With EXWAVE_API_KEY an ID is taken as is (no Nexus call).
 */
export async function findPlatform(ctx: Context, ref: string, list?: Account[]): Promise<FoundPlatform> {
  const all = list ?? (await accounts(ctx));
  if (all.length === 0) {
    if (UUID.test(ref)) return { platform: { id: ref.toLowerCase(), slug: ref, name: ref } };
    throw new CliError(`Platform "${ref}" is a slug: log in (exwave login) or set EXWAVE_API_KEY so the CLI can look it up, or pass its UUID.`, EXIT.auth);
  }
  if (all.length === 1 && all[0]!.source === "api_key" && UUID.test(ref)) {
    return { platform: { id: ref.toLowerCase(), slug: ref, name: ref }, account: all[0] };
  }
  const results = await forEachAccount(ctx, all, (a) => a.api.platforms());
  let matches: FoundPlatform[] = results.flatMap((r) =>
    r.value.filter((p) => p.id.toLowerCase() === ref.toLowerCase() || p.slug === ref).map((platform) => ({ platform, account: r.account })),
  );
  if (matches.length === 0) matches = await environmentAt(ref, results);
  if (matches.length === 0) throw new CliError(`No platform "${ref}" in your organizations.`, EXIT.notFound);
  const orgs = await Promise.all(matches.map((m) => m.account!.organization()));
  return choose(
    ctx,
    matches,
    (m) => `${orgs[matches.indexOf(m)]!.slug}/${m.platform.slug}`,
    `Several organizations have a platform "${ref}"`,
    "Pass the platform's UUID.",
  );
}

/** Lists of games leave environments out: `boss-rush--dev` is looked up in boss-rush, an ID is asked for. */
async function environmentAt(ref: string, results: { account: Account; value: PlatformSummary[] }[]): Promise<FoundPlatform[]> {
  if (UUID.test(ref)) {
    const id = ref.toLowerCase();
    const found = await Promise.all(results.map(async ({ account }) => ((await account.api.connection(id).catch(notFound)) ? [{ platform: { id, slug: id, name: id }, account }] : [])));
    return found.flat();
  }
  const cut = ref.lastIndexOf("--");
  if (cut < 0) return [];
  const found = await Promise.all(
    results.flatMap(({ account, value }) =>
      value
        .filter((p) => p.slug === ref.slice(0, cut))
        .map(async (game) => {
          const environment = ((await account.api.environments(game.id).catch(notFound)) ?? []).find((e) => e.slug === ref);
          return environment ? [{ platform: { ...game, id: environment.platformId, slug: ref }, account, environment }] : [];
        }),
    ),
  );
  return found.flat();
}

function notFound(e: unknown): undefined {
  if (e instanceof CliError && e.exitCode === EXIT.notFound) return undefined;
  throw e;
}

export interface BindOptions {
  /** The command changes something: a key that can't see the environments gets a warning. */
  changes?: boolean;
  /** `game`: the command is about the whole game, such as its billing, never one environment. */
  scope?: "game";
  /** Production when nobody chose an environment, instead of the rules for a computer. */
  fallback?: "production";
  /** Do not look the game up: the key may not be allowed to list games. */
  asWritten?: boolean;
}

/**
 * Finds what a command acts on: the game (`--game`, EXWAVE_GAME, exwave.toml), its
 * environment (src/environments.ts), and the key (EXWAVE_API_KEY, else the login key of the
 * game's organization). Fills `config.platform` with the ID every service takes.
 */
export async function bindRemote(ctx: Context, config: Config, flags: PlatformFlags, opts: BindOptions = {}): Promise<void> {
  const list = await accounts(ctx);
  const ref = config.platform;
  if (!ref) {
    throw new CliError(`No game. Pass --game <slug>, export EXWAVE_GAME, or set game in ${PROJECT_FILE} (exwave init writes it).`, EXIT.usage);
  }
  const { choice } = config;
  if (list.length === 0 && UUID.test(ref) && choice && choice.name !== PRODUCTION && config.gameFrom !== "envs") {
    throw new CliError(`Finding the environment ${choice.name} (from ${choice.from}) needs a login. Run exwave login, or set EXWAVE_API_KEY.`, EXIT.auth);
  }
  const found: FoundPlatform = opts.asWritten ? { platform: { id: ref, slug: ref, name: ref }, account: list[0] } : await findPlatform(ctx, ref, list);
  const { platform, account } = found;
  if (account) {
    config.apiKey ??= account.key;
    config.logsApiKey ??= account.key;
  }
  const bind = (id: string, slug: string, label: string, game: PlatformSummary, envName: string | undefined) => {
    config.platform = id.toLowerCase();
    config.envName = envName;
    config.bound = { game, slug, label, account };
  };
  const asIs = (envName = config.envName) => bind(platform.id, platform.slug, config.game!, platform, envName);

  if (opts.scope === "game") {
    if (found.environment) throw new UsageError(`This is about the whole game, and ${ref} is one environment. Name the game with --game.`);
    if (choice && choice.from !== "exwave use" && choice.name !== PRODUCTION && config.gameFrom !== "envs") {
      throw new UsageError(`This is about the whole game, not about ${choice.name}. Nothing was changed: run it again without ${choice.from}.`);
    }
    return asIs(undefined);
  }
  if (found.environment) {
    if (choice && choice.name !== found.environment.name) throw new UsageError(`${ref} is the environment ${found.environment.name}, and ${choice.from} says ${choice.name}. Keep one of them.`);
    return asIs(found.environment.name);
  }
  // [envs.dev] game = "other": that whole game stands for dev.
  if (config.gameFrom === "envs") return asIs();
  // Somebody gave an ID outside the project file: exactly that one.
  const exact = UUID.test(ref) && config.gameFrom !== "project";
  if (!account || (!choice && (exact || opts.fallback === "production"))) return asIs();
  if (choice?.name === PRODUCTION && (!UUID.test(ref) || !exact)) return bind(platform.id, platform.slug, label(config.game!, PRODUCTION), platform, PRODUCTION);

  let envs: GameEnvironment[];
  try {
    envs = await account.api.environments(platform.id);
  } catch (e) {
    if (!(e instanceof CliError) || (e.exitCode !== EXIT.forbidden && e.exitCode !== EXIT.notFound)) throw e;
    if (choice || (opts.asWritten && e.apiError?.code === "platform_not_found")) {
      if (e.exitCode === EXIT.notFound) throw new CliError(`${config.game} is not a game this key or login can see${choice ? `, so ${choice.name} (from ${choice.from}) can't be found in it` : ""}. Name the game itself, and its environment with --env.`, EXIT.notFound);
      throw new CliError(`EXWAVE_API_KEY can't see the environments of ${config.game}, so ${choice!.name} can't be found. In Nexus, give the key Read for Platform.`, EXIT.forbidden);
    }
    if (opts.changes && e.exitCode === EXIT.forbidden) {
      ui(ctx.out).warn(`EXWAVE_API_KEY can't see the environments of ${config.game}, so this goes to production. Say so with --env production, or give the key Read for Platform in Nexus.`);
    }
    return asIs();
  }
  const production = envs.find((e) => e.isProduction);
  const game: PlatformSummary = { ...platform, slug: UUID.test(platform.slug) ? (production?.slug ?? platform.slug) : platform.slug };
  const env = choice ? environmentNamed(envs, choice.name, config.game!, choice.from) : await chooseEnvironment(ctx, config, envs, config.game!, account);
  // The same rule as when dev is named: exwave.toml can say that another game stands for it.
  const own = choice ? undefined : config.project?.envs?.[env.name]?.game;
  if (own && config.gameFrom === "project") {
    Object.assign(config, { platform: own, game: own, gameFrom: "envs", envName: env.name });
    return bindRemote(ctx, config, flags, opts);
  }
  bind(env.isProduction ? platform.id : env.platformId, env.slug, envs.length > 1 || choice ? label(config.game!, env.name) : config.game!, game, env.name);
}

const label = (game: string, env: string) => `${game}, environment ${env}`;

/** `bindRemote` for commands that also work without a game or a login. */
export async function bindIfPossible(ctx: Context, config: Config, flags: PlatformFlags): Promise<boolean> {
  if (!config.platform) return false;
  try {
    await bindRemote(ctx, config, flags);
    return true;
  } catch (e) {
    const named = flags.platform || flags.env || ctx.env.EXWAVE_ENV || ctx.env.EXWAVE_GAME || ctx.env.EXWAVE_PLATFORM;
    if (named || !(e instanceof CliError) || e.exitCode === EXIT.usage) throw e;
    ctx.out.err(`Warning: ${e.message} Going on without the game.`);
    return false;
  }
}

/**
 * The key for a call that names no platform (`/v1/organization`, `/v1/platforms`,
 * `/v1/me`): EXWAVE_API_KEY, else the login key of `--org`, of the only organization, or
 * of the one picked.
 */
export async function organizationAccount(ctx: Context, flags: { org?: string }): Promise<Account> {
  const list = await accounts(ctx);
  if (list.length === 0) throw new CliError("You are not logged in. Run exwave login, or set EXWAVE_API_KEY.", EXIT.auth);
  if (list.length === 1) return list[0]!;
  const orgs = await Promise.all(list.map((a) => a.organization()));
  const org = flags.org ?? readProjectEnv(ctx.cwd)?.value.organization;
  if (org) {
    const i = orgs.findIndex((o) => o.slug === org || o.id === org);
    if (i < 0) throw new CliError(`You have no access to organization "${org}". Logged in to: ${orgs.map((o) => o.slug).join(", ")}.`, EXIT.forbidden);
    return list[i]!;
  }
  return choose(ctx, list, (a) => orgs[list.indexOf(a)]!.slug, "You are logged in to several organizations", "Pass --org <slug>.");
}
