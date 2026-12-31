import { ApiClient } from "../client.js";
import type { Config } from "../config.js";
import { UUID } from "../constants.js";
import type { Context } from "../context.js";
import { PRODUCTION } from "../environments.js";
import { CliError, EXIT } from "../errors.js";
import { git } from "../git.js";
import { type GithubConnection, GithubConnectionApi } from "./connection.js";
import { findRepository } from "./repository.js";

/**
 * Stops a deploy from a computer to an environment that follows another branch: the next
 * push to that branch would replace it. `instead` names what can still be done.
 */
export async function assertBranchDeploys(ctx: Context, config: Config, instead = ""): Promise<void> {
  if (ctx.env.CI || !config.apiKey || !config.platform) return;
  let connection: GithubConnection | undefined;
  try {
    connection = await new GithubConnectionApi(new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch), config.platform).get();
  } catch (e) {
    // A key that may only deploy can't read the connection. The deploy itself says what is wrong with a game.
    if (e instanceof CliError && (e.exitCode === EXIT.forbidden || e.exitCode === EXIT.notFound)) return;
    throw e;
  }
  const { platform } = config;
  const followed = connection?.branches.find((b) => (UUID.test(platform) ? b.platform_id.toLowerCase() === platform.toLowerCase() : b.environment === (config.envName ?? PRODUCTION)));
  if (!connection || !followed) return;
  const repo = findRepository(ctx.cwd);
  const here = repo?.github?.toLowerCase() === connection.repository.toLowerCase() ? git(repo.top, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : undefined;
  if (here === followed.branch) return;
  const { environment, branch } = followed;
  throw new CliError(`${environment} follows the branch ${branch} of ${connection.repository}, so nothing was deployed: the next push there would replace it. Merge your work into ${branch} and push.${instead}`, EXIT.conflict);
}
