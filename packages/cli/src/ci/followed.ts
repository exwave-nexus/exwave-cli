import { ApiClient } from "../client.js";
import type { Config } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { PRODUCTION } from "../environments.js";
import { CliError, EXIT } from "../errors.js";
import { git } from "../git.js";
import { ui } from "../ui/print.js";
import { type FollowedBranch, type GithubConnection, GithubConnectionApi } from "./connection.js";
import { findRepository } from "./repository.js";

/** The branch that the chosen environment follows, if any. */
async function findFollowed(ctx: Context, config: Config): Promise<{ connection: GithubConnection; followed: FollowedBranch } | undefined> {
  const { platform, apiKey } = config;
  if (!apiKey || !platform) return undefined;
  const connection = await new GithubConnectionApi(new ApiClient(ctx.apiUrl, apiKey, ctx.fetch), platform).get();
  const followed = connection?.branches.find((b) => (UUID.test(platform) ? b.platform_id.toLowerCase() === platform.toLowerCase() : b.environment === (config.envName ?? PRODUCTION)));
  return connection && followed ? { connection, followed } : undefined;
}

/** After a rollback: says that pushes no longer deploy. The rollback is done, so a failure here says nothing. */
export async function sayPaused(ctx: Context, config: Config): Promise<void> {
  const found = await findFollowed(ctx, config).catch(() => undefined);
  if (!found?.followed.paused) return;
  const { environment, branch } = found.followed;
  ui(ctx.out).warn(`Pushes to ${branch} no longer deploy to ${environment}, so that they can't undo this rollback. When your fix is ready: exwave ci resume ${environment}`);
}

/**
 * Stops a deploy from a computer to an environment that follows another branch: the next
 * push to that branch would replace it. `instead` names what can still be done.
 */
export async function assertBranchDeploys(ctx: Context, config: Config, instead = ""): Promise<void> {
  if (ctx.env.CI) return;
  let found: Awaited<ReturnType<typeof findFollowed>>;
  try {
    found = await findFollowed(ctx, config);
  } catch (e) {
    // A key that may only deploy can't read the connection. The deploy itself says what is wrong with a game.
    if (e instanceof CliError && (e.exitCode === EXIT.forbidden || e.exitCode === EXIT.notFound)) return;
    throw e;
  }
  if (!found) return;
  const { connection, followed } = found;
  const repo = findRepository(ctx.cwd);
  const here = repo?.github?.toLowerCase() === connection.repository.toLowerCase() ? git(repo.top, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : undefined;
  if (here === followed.branch) return;
  const { environment, branch } = followed;
  throw new CliError(`${environment} follows the branch ${branch} of ${connection.repository}, so nothing was deployed: the next push there would replace it. Merge your work into ${branch} and push.${instead}`, EXIT.conflict);
}
