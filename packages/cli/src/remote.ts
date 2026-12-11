import { type Config, PROJECT_FILE } from "./config.js";
import { UUID } from "./constants.js";
import type { Context } from "./context.js";
import { type Account, accounts, choose, forEachAccount, type ListedEnvironment, selectEnvironment } from "./environments.js";
import { CliError, EXIT } from "./errors.js";
import type { PlatformSummary } from "./nexus.js";
import { readProjectEnv } from "./project.js";

export interface PlatformFlags {
  platform?: string;
  env?: string;
  org?: string;
}

/**
 * Finds a platform given as a slug or UUID among the caller's organizations.
 * With EXWAVE_API_KEY a UUID is taken as is (no Nexus call).
 */
export async function findPlatform(ctx: Context, ref: string, list?: Account[]): Promise<{ platform: PlatformSummary; account?: Account }> {
  const all = list ?? (await accounts(ctx));
  if (all.length === 0) {
    if (UUID.test(ref)) return { platform: { id: ref.toLowerCase(), slug: ref, name: ref } };
    throw new CliError(`Platform "${ref}" is a slug: log in (exwave login) or set EXWAVE_API_KEY so the CLI can look it up, or pass its UUID.`, EXIT.auth);
  }
  if (all.length === 1 && all[0]!.source === "api_key" && UUID.test(ref)) {
    return { platform: { id: ref.toLowerCase(), slug: ref, name: ref }, account: all[0] };
  }
  const results = await forEachAccount(ctx, all, (a) => a.api.platforms());
  const matches = results.flatMap((r) =>
    r.value.filter((p) => p.id.toLowerCase() === ref.toLowerCase() || p.slug === ref).map((platform) => ({ platform, account: r.account })),
  );
  if (matches.length === 0) throw new CliError(`No platform "${ref}" in your organizations.`, EXIT.notFound);
  const orgs = await Promise.all(matches.map((m) => m.account.organization()));
  return choose(
    ctx,
    matches,
    (m) => `${orgs[matches.indexOf(m)]!.slug}/${m.platform.slug}`,
    `Several organizations have a platform "${ref}"`,
    "Pass the platform's UUID.",
  );
}

/** The distinct platforms an env's references of one kind point at. */
export function envPlatforms(env: ListedEnvironment, kind?: string): { id: string; slug: string }[] {
  const seen = new Map<string, { id: string; slug: string }>();
  for (const r of env.references) if ((!kind || r.kind === kind) && !seen.has(r.platform.id)) seen.set(r.platform.id, r.platform);
  return [...seen.values()];
}

/**
 * Picks the env for a command that can work without one: an explicit env must exist,
 * but a failing default lookup is only a warning.
 */
export async function optionalEnvironment(ctx: Context, flags: { env?: string; org?: string }): Promise<ListedEnvironment | undefined> {
  const explicit = Boolean(flags.env || ctx.env.EXWAVE_ENV);
  try {
    return await selectEnvironment(ctx, flags, { optional: true });
  } catch (e) {
    if (explicit || !(e instanceof CliError)) throw e;
    // .exwave/env.json or a default that cannot be used: say so and go on without an env.
    ctx.out.err(`Warning: ${e.message} Going on without an env.`);
    return undefined;
  }
}

/**
 * Section 3.4 and 7: the platform from `--platform`, EXWAVE_PLATFORM, exwave.json, then
 * the selected env's `functions_url` references; the key from EXWAVE_API_KEY, then the
 * `exwave login` key of the platform's organization. Fills `config.platform` (a UUID),
 * `config.apiKey` and `config.logsApiKey`.
 */
export async function bindRemote(ctx: Context, config: Config, flags: PlatformFlags, kind: string | undefined = "functions_url"): Promise<void> {
  const list = await accounts(ctx);
  let ref = config.platform;
  let account: Account | undefined;
  if (!ref) {
    const env = list.length > 0 ? await optionalEnvironment(ctx, flags) : undefined;
    const platforms = env ? envPlatforms(env, kind) : [];
    if (platforms.length === 0) {
      throw new CliError(
        `No platform. Pass --platform <slug or uuid>, export EXWAVE_PLATFORM, set "platform" in ${PROJECT_FILE}` +
          (list.length > 0
            ? kind
              ? ", or add a functions URL reference to your env."
              : ", or use an env that points at one."
            : ", or log in (exwave login) and use an env."),
        EXIT.usage,
      );
    }
    const p = await choose(ctx, platforms, (x) => x.slug, `Env ${env!.name} points at several platforms`, "Pass --platform <slug>.");
    ref = p.id;
    account = env!.account;
  }
  if (!account && !(list.length === 0 && UUID.test(ref))) {
    const found = await findPlatform(ctx, ref, list);
    ref = found.platform.id;
    account = found.account;
  }
  config.platform = ref.toLowerCase();
  if (!config.apiKey && account) config.apiKey = account.key;
  if (!config.logsApiKey && account) config.logsApiKey = account.key;
}

/**
 * The key for a call that names no platform (`/v1/organization`, `/v1/platforms`,
 * `/v1/environments`, `/v1/me`): EXWAVE_API_KEY, else the login key of `--org`, of the
 * only organization, or of the one picked.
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
