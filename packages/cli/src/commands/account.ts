import type { Context } from "../context.js";
import { pollDeviceToken, requestDeviceCode } from "../device.js";
import { accounts, forEachAccount } from "../environments.js";
import { CliError } from "../errors.js";
import { NexusApi } from "../nexus.js";
import { table } from "../output.js";

/**
 * `exwave login [--no-browser]`: Better Auth device flow, then POST /v1/cli/login,
 * which creates one CLI key per organization. The keys go to the OS keychain.
 */
export async function login(ctx: Context, opts: { browser?: boolean } = {}): Promise<void> {
  const code = await requestDeviceCode(ctx.fetch, ctx.nexusAuthUrl);
  // Nexus shows the machine and CLI version on the approval page (display only).
  const query = new URLSearchParams({ user_code: code.user_code, hostname: ctx.hostname, cli_version: ctx.cliVersion });
  const url = `${ctx.nexusUrl}/device?${query}`;
  ctx.out.err(`Your code: ${code.user_code}`);
  ctx.out.err(`Approve this machine (${ctx.hostname}) at: ${url}`);
  if (opts.browser !== false) ctx.openUrl(url);
  ctx.out.err("Waiting for the approval…");
  const sessionToken = await pollDeviceToken(ctx.fetch, ctx.nexusAuthUrl, code, ctx.sleep);
  const res = await NexusApi.login(ctx.apiUrl, sessionToken, { hostname: ctx.hostname, cliVersion: ctx.cliVersion }, ctx.fetch);
  if (res.organizations.length === 0) {
    throw new CliError("You are not an owner, admin or member of any organization, so there is nothing to log in to.");
  }
  await ctx.store.save({ user: res.user, organizations: res.organizations });
  ctx.out.out(`Logged in as ${res.user.email ?? res.user.name ?? res.user.id}.`);
  ctx.out.out(table([["ORGANIZATION", "ROLE", "KEY EXPIRES"], ...res.organizations.map((o) => [o.slug, o.role, o.expiresAt.slice(0, 10)])]).join("\n"));
  ctx.out.err(`Keys stored in ${ctx.store.describe()}.`);
  if (ctx.env.EXWAVE_API_KEY) ctx.out.err("Note: EXWAVE_API_KEY is set and takes precedence over this login.");
}

/** `exwave logout`: deletes every CLI key through Nexus, then from the keychain. */
export async function logout(ctx: Context): Promise<void> {
  const login = await ctx.store.load();
  if (!login) {
    ctx.out.out("You are not logged in.");
    return;
  }
  const failures: string[] = [];
  await Promise.all(
    login.organizations.map(async (o) => {
      try {
        await new NexusApi(ctx.apiUrl, o.key, ctx.fetch).logout();
      } catch (e) {
        // 401: the key is already expired or revoked, which is the goal.
        if ((e as { status?: number }).status !== 401) failures.push(`${o.slug}: ${(e as Error).message}`);
      }
    }),
  );
  await ctx.store.clear();
  for (const f of failures) ctx.out.err(`Warning: could not revoke the key for ${f}. Revoke it in Nexus (account settings, CLI logins).`);
  ctx.out.out(`Logged out ${login.user.email ?? login.user.name ?? login.user.id}.`);
}

/** `exwave whoami`: the user and their organizations with roles, or the API key's name and org. */
export async function whoami(ctx: Context): Promise<void> {
  const list = await accounts(ctx);
  if (list.length === 0) {
    ctx.out.out("Not logged in. Run exwave login, or set EXWAVE_API_KEY.");
    return;
  }
  const results = await forEachAccount(ctx, list, (a) => a.api.me());
  if (ctx.out.json) {
    ctx.out.out(JSON.stringify({ data: results.map((r) => r.value) }, null, 2));
    return;
  }
  const first = results[0]!.value;
  if (first.kind === "api_key") {
    ctx.out.out(`API key ${first.apiKey?.name ?? first.apiKey?.id ?? ""} (EXWAVE_API_KEY) of organization ${first.organization.slug} (${first.organization.name}).`);
    return;
  }
  ctx.out.out(`${first.user?.email ?? "?"}${first.user?.name ? ` (${first.user.name})` : ""}, logged in from ${ctx.store.describe()}.`);
  ctx.out.out(table([["ORGANIZATION", "NAME", "ROLE"], ...results.map((r) => [r.value.organization.slug, r.value.organization.name, r.value.role ?? ""])]).join("\n"));
}
