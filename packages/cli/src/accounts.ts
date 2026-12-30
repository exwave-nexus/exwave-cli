import type { Context } from "./context.js";
import { CliError, EXIT } from "./errors.js";
import { NexusApi, type Organization } from "./nexus.js";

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
