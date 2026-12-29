import { ApiClient } from "../client.js";
import type { Config } from "../config.js";
import { requireRemote } from "../config.js";
import type { Context } from "../context.js";
import { CliError } from "../errors.js";

/** The rule in Exwave: this repository and branch can update the game's functions. */
export interface GithubConnection {
  repository: string;
  branch: string;
  functions_folder: string;
  /** True after a rollback, until the developer resumes. */
  paused: boolean;
  last_deploy: { commit: string; run_url: string; created_at: string } | null;
  created_at: string;
}

export const notConnected = (e: unknown): e is CliError => e instanceof CliError && e.apiError?.code === "github_not_connected";

export class GithubConnectionApi {
  private readonly client: ApiClient;
  private readonly path: { platform: string };

  constructor(ctx: Context, config: Config) {
    const { platform, apiKey } = requireRemote(config);
    this.client = new ApiClient(ctx.apiUrl, apiKey, ctx.fetch);
    this.path = { platform };
  }

  /** The rule, or undefined when there is none. */
  async get(signal?: AbortSignal): Promise<GithubConnection | undefined> {
    try {
      return await this.client.json<GithubConnection>("functions.github_connection.get", { path: this.path, signal }, "Reading the GitHub rule");
    } catch (e) {
      if (notConnected(e)) return undefined;
      throw e;
    }
  }

  put(body: Pick<GithubConnection, "repository" | "branch" | "functions_folder">): Promise<GithubConnection> {
    return this.client.json("functions.github_connection.set", { path: this.path, body }, "Saving the GitHub rule");
  }

  resume(): Promise<GithubConnection> {
    return this.client.json("functions.github_connection.update", { path: this.path, body: { paused: false } }, "Resuming automatic deploys");
  }

  /** False when there was no rule to delete. */
  async delete(): Promise<boolean> {
    try {
      await this.client.call("functions.github_connection.delete", { path: this.path }, "Deleting the GitHub rule");
      return true;
    } catch (e) {
      if (notConnected(e)) return false;
      throw e;
    }
  }
}
