import type { Context } from "./context.js";
import { CliError, EXIT } from "./errors.js";
import { type EnvironmentSummary, describeUnusable, NexusApi, type Organization, type ResolvedEnvironment } from "./nexus.js";
import { readProjectEnv } from "./project.js";

/**
 * A credential the CLI can call Nexus with: EXWAVE_API_KEY (CI, one organization),
 * or one CLI key per organization from `exwave login`.
 */
export interface Account {
  source: "api_key" | "login";
  api: NexusApi;
  key: string;
  /** The organization; for EXWAVE_API_KEY it is read from GET /me on first use. */
  organization(): Promise<Organization>;
  role?: string;
}

export interface ListedEnvironment extends EnvironmentSummary {
  account: Account;
  org: Organization;
}

/** EXWAVE_API_KEY first (CI), else the keys of `exwave login` that have not expired. */
export async function accounts(ctx: Context): Promise<Account[]> {
  const apiKey = ctx.env.EXWAVE_API_KEY;
  if (apiKey) {
    const api = new NexusApi(ctx.apiUrl, apiKey, ctx.fetch, "Check EXWAVE_API_KEY.");
    let org: Promise<Organization> | undefined;
    return [
      {
        source: "api_key",
        api,
        key: apiKey,
        organization: () => (org ??= api.me().then((m) => m.organization)),
      },
    ];
  }
  const login = await ctx.store.load();
  if (!login) return [];
  const now = Date.now();
  const live = login.organizations.filter((o) => !o.expiresAt || Date.parse(o.expiresAt) > now);
  if (live.length < login.organizations.length) {
    const expired = login.organizations.filter((o) => !live.includes(o)).map((o) => o.slug);
    ctx.out.err(`Warning: your login for ${expired.join(", ")} has expired. Run: exwave login`);
  }
  return live.map((o) => ({
    source: "login" as const,
    api: new NexusApi(ctx.apiUrl, o.key, ctx.fetch),
    key: o.key,
    role: o.role,
    organization: async () => ({ id: o.id, slug: o.slug, name: o.name }),
  }));
}

export async function requireAccounts(ctx: Context): Promise<Account[]> {
  const list = await accounts(ctx);
  if (list.length === 0) throw new CliError("You are not logged in. Run exwave login, or set EXWAVE_API_KEY.");
  return list;
}

/**
 * Calls every account in parallel. A failing organization is a warning as long as
 * another one answers.
 */
export async function forEachAccount<T>(ctx: Context, list: Account[], fn: (a: Account) => Promise<T>): Promise<{ account: Account; value: T }[]> {
  const settled = await Promise.allSettled(list.map(async (account) => ({ account, value: await fn(account) })));
  const ok = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  const failed = settled.flatMap((s) => (s.status === "rejected" ? [s.reason as Error] : []));
  if (ok.length === 0 && failed.length > 0) throw failed[0];
  for (const e of failed) ctx.out.err(`Warning: ${e.message}`);
  return ok;
}

export async function listEnvironments(ctx: Context, list: Account[]): Promise<ListedEnvironment[]> {
  const results = await forEachAccount(ctx, list, async (account) => {
    const [org, envs] = await Promise.all([account.organization(), account.api.environments()]);
    return envs.map((e) => ({ ...e, account, org }));
  });
  return results.flatMap((r) => r.value);
}

/**
 * The ambiguity rule: one candidate is used; several are offered in a picker, or
 * fail with a clear message when the CLI cannot ask.
 */
export async function choose<T>(ctx: Context, items: T[], label: (item: T) => string, question: string, hint: string): Promise<T> {
  if (items.length === 0) throw new Error("choose() needs at least one item");
  if (items.length === 1) return items[0]!;
  if (!ctx.prompt) {
    throw new CliError(`${question}: ${items.map(label).join(", ")}. ${hint}`, EXIT.usage);
  }
  return items[await ctx.prompt.select(`${question}:`, items.map(label))]!;
}

export function envLabel(e: ListedEnvironment): string {
  return `${e.org.slug}/${e.name}${e.owner === "user" ? " (personal)" : ""}`;
}

export function environmentsUrl(ctx: Context, orgSlug?: string): string {
  return orgSlug ? `${ctx.nexusUrl}/app/org/${orgSlug}/environments` : `${ctx.nexusUrl}/app`;
}

/** Prints where to create an env (and opens it when interactive), then fails. */
async function noEnvironment(ctx: Context, message: string, list: Account[]): Promise<never> {
  const orgs = await Promise.all(list.map((a) => a.organization().catch(() => undefined)));
  const known = orgs.filter((o): o is Organization => Boolean(o));
  const url = environmentsUrl(ctx, known.length === 1 ? known[0]!.slug : undefined);
  if (ctx.prompt) ctx.openUrl(url);
  throw new CliError(`${message}. Create or pick one in Nexus: ${url}`);
}

export interface EnvRequest {
  name?: string;
  org?: string;
  /** Where the name came from, for messages. */
  source: "--env" | "EXWAVE_ENV" | ".exwave/env.json" | "default";
}

/** Section 3.3, steps 1 to 3: `--env`, EXWAVE_ENV, then `.exwave/env.json`. */
export function requestedEnvironment(ctx: Context, flags: { env?: string; org?: string }): EnvRequest {
  if (flags.env) return { name: flags.env, org: flags.org, source: "--env" };
  if (ctx.env.EXWAVE_ENV) return { name: ctx.env.EXWAVE_ENV, org: flags.org, source: "EXWAVE_ENV" };
  const project = readProjectEnv(ctx.cwd);
  if (project) {
    return { name: project.value.environment, org: flags.org ?? project.value.organization, source: ".exwave/env.json" };
  }
  return { org: flags.org, source: "default" };
}

/**
 * The candidates for a request, without asking anything: by name (personal env first,
 * then org env, per organization), else the personal default, else the org defaults.
 */
export function matchEnvironments(
  envs: ListedEnvironment[],
  request: Pick<EnvRequest, "name" | "org">,
): { reason: "name" | "user_default" | "org_default" | "none"; candidates: ListedEnvironment[] } {
  const inOrg = request.org ? envs.filter((e) => e.org.slug === request.org || e.org.id === request.org) : envs;
  if (request.name) {
    const byOrg = new Map<string, ListedEnvironment>();
    for (const e of inOrg.filter((x) => x.name === request.name)) {
      const current = byOrg.get(e.org.id);
      // A personal env wins over an org env with the same name.
      if (!current || (current.owner === "org" && e.owner === "user")) byOrg.set(e.org.id, e);
    }
    return { reason: "name", candidates: [...byOrg.values()] };
  }
  const personal = inOrg.filter((e) => e.isUserDefault);
  if (personal.length > 0) return { reason: "user_default", candidates: personal };
  const orgDefaults = inOrg.filter((e) => e.owner === "org" && e.isOrgDefault);
  if (orgDefaults.length > 0) return { reason: "org_default", candidates: orgDefaults };
  return { reason: "none", candidates: [] };
}

export interface SelectOptions {
  /** Return undefined instead of failing when nothing names an env and there is no default or no login. */
  optional?: boolean;
  /** `env show` shows unusable envs too. */
  allowUnusable?: boolean;
}

/**
 * Picks the env (section 3.3): a name resolves to the user's personal env first, then
 * to the org env; without a name, the personal default, then the org default. Several
 * organizations with a match follow the ambiguity rule (`--org` settles it).
 */
export async function selectEnvironment(
  ctx: Context,
  flags: { env?: string; org?: string },
  opts: SelectOptions = {},
): Promise<ListedEnvironment | undefined> {
  const request = requestedEnvironment(ctx, flags);
  const list = await accounts(ctx);
  if (list.length === 0) {
    if (opts.optional && !request.name) return undefined;
    throw new CliError(
      request.name
        ? `Env "${request.name}" (from ${request.source}) needs a login. Run exwave login, or set EXWAVE_API_KEY.`
        : "You are not logged in. Run exwave login, or set EXWAVE_API_KEY.",
    );
  }
  const envs = await listEnvironments(ctx, list);
  if (request.org) {
    const orgs = await Promise.all(list.map((a) => a.organization()));
    if (!orgs.some((o) => o.slug === request.org || o.id === request.org)) {
      throw new CliError(
        `You have no access to organization "${request.org}"` +
          (request.source === ".exwave/env.json" ? " (from .exwave/env.json; change it with exwave use)" : "") +
          `. Logged in to: ${orgs.map((o) => o.slug).join(", ")}.`,
      );
    }
  }

  const match = matchEnvironments(envs, request);
  let chosen: ListedEnvironment;
  switch (match.reason) {
    case "name":
      if (match.candidates.length === 0) {
        return noEnvironment(ctx, `No environment named "${request.name}" (from ${request.source})`, list);
      }
      chosen = await choose(ctx, match.candidates, envLabel, `Several organizations have an env named "${request.name}"`, "Pass --org <slug>.");
      break;
    case "user_default":
      chosen = await choose(ctx, match.candidates, envLabel, "You have several default envs", "Pass --env <name>.");
      break;
    case "org_default":
      chosen = await choose(
        ctx,
        match.candidates,
        envLabel,
        "Several organizations have a default env",
        "Pass --env <name> or --org <slug>, or pick one for this project with exwave use.",
      );
      break;
    default:
      if (opts.optional) return undefined;
      return noEnvironment(ctx, "No env selected and no default env", list);
  }
  if (!chosen.usable && !opts.allowUnusable) {
    throw new CliError(`Env "${chosen.name}" is not usable by you: ${describeUnusable(chosen.unusableReason)}.`);
  }
  return chosen;
}

export function resolveEnvironment(ctx: Context, env: ListedEnvironment, command: string): Promise<ResolvedEnvironment> {
  return env.account.api.resolve({ name: env.name, command, cliVersion: ctx.cliVersion, hostname: ctx.hostname });
}
