import type { ApiClient } from "../client.js";
import { CliError } from "../errors.js";

/** The branch an environment follows. */
export interface FollowedBranch {
  environment: string;
  platform_id: string;
  branch: string;
  /** True after a rollback, until somebody resumes. */
  paused: boolean;
  last_deploy: { commit: string; run_url: string; deployed_at: string } | null;
}

/** The one GitHub repository of a game, and which branch deploys to which environment. */
export interface GithubConnection {
  repository: string;
  connected_at: string;
  branches: FollowedBranch[];
}

export const notConnected = (e: unknown): e is CliError => e instanceof CliError && e.apiError?.code === "github_not_connected";

export class GithubConnectionApi {
  private readonly path: { platform: string };

  constructor(
    private readonly client: ApiClient,
    platform: string,
  ) {
    this.path = { platform };
  }

  private async connection(op: string, what: string, body?: unknown, more?: Record<string, string>): Promise<GithubConnection> {
    return (await this.client.json<{ github: GithubConnection }>(op, { path: { ...this.path, ...more }, body }, what)).github;
  }

  /** Undefined when the game has no repository. */
  async get(): Promise<GithubConnection | undefined> {
    try {
      return await this.connection("platforms.github.get", "Reading the GitHub connection");
    } catch (e) {
      if (notConnected(e)) return undefined;
      throw e;
    }
  }

  /** Replaces the whole connection: an environment that is not named follows no branch. */
  set(repository: string, branches: { environment: string; branch: string }[]): Promise<GithubConnection> {
    return this.connection("platforms.github.set", "Connecting the repository", { repository, branches });
  }

  resume(environment: string): Promise<GithubConnection> {
    return this.connection("platforms.github.branches.update", `Resuming ${environment}`, { paused: false }, { environment });
  }

  async delete(): Promise<void> {
    await this.client.call("platforms.github.delete", { path: this.path }, "Disconnecting the repository");
  }
}
