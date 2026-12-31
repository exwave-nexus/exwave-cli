import { ApiClient } from "./client.js";
import type { Fetch } from "./http.js";

/** The CLI's view of Nexus's `/v1` answers (camelCase inside the CLI). */

/** An environment of a game, such as `dev`. Production is the game itself. */
export interface GameEnvironment {
  name: string;
  /** The ID every service takes as the platform. */
  platformId: string;
  /** `boss-rush--dev`; for production the game's own. */
  slug: string;
  isProduction: boolean;
  state: "active" | "deleting";
  createdAt: string;
}

/** What an app needs to reach a game or environment. Both are public. */
export interface Connection {
  publishableKey: string;
  functionsUrl: string;
}

export interface Organization {
  id: string;
  slug: string;
  name: string;
}

export interface Me {
  kind: "user" | "api_key";
  user?: { id: string; email: string; name?: string | null };
  apiKey?: { id: string; name: string | null };
  organization: Organization;
  role?: string;
  permissions?: Record<string, string[]>;
}

export interface PlatformSummary {
  id: string;
  slug: string;
  name: string;
}

export interface LoginResponse {
  user: { id: string; email: string | null; name?: string | null };
  organizations: {
    id: string;
    slug: string;
    name: string;
    role: string;
    keyId: string;
    key: string;
    expiresAt: string;
  }[];
}

type Snake = Record<string, unknown>;

export function environmentFromApi(e: Snake): GameEnvironment {
  return {
    name: e.name as string,
    platformId: (e.platform_id as string).toLowerCase(),
    slug: e.slug as string,
    isProduction: Boolean(e.is_production),
    state: e.state as GameEnvironment["state"],
    createdAt: e.created_at as string,
  };
}

/**
 * Nexus's part of the developer API (`/v1/me`, `/v1/platforms` and a game's
 * environments, `/v1/cli/login`) on api.exwave.net. One client per credential: one CLI key per
 * organization, or EXWAVE_API_KEY.
 */
export class NexusApi {
  readonly client: ApiClient;
  constructor(
    baseUrl: string,
    key: string,
    fetchImpl: Fetch,
    /** Added to 401 errors: how to get a fresh credential. */
    onUnauthorized = "Run: exwave login",
  ) {
    this.client = new ApiClient(baseUrl, key, fetchImpl, onUnauthorized);
  }

  private call<T>(id: string, what: string, body?: unknown, path?: Record<string, string>): Promise<T> {
    return this.client.json<T>(id, { body, path }, what);
  }

  async me(): Promise<Me> {
    const m = await this.call<Snake>("cli.me", "Reading your identity");
    const key = m.api_key as { id: string; name: string | null } | undefined;
    return {
      kind: m.kind as Me["kind"],
      user: m.user as Me["user"],
      apiKey: key,
      organization: m.organization as Organization,
      role: m.role as string | undefined,
      permissions: m.permissions as Me["permissions"],
    };
  }

  platforms(): Promise<PlatformSummary[]> {
    return this.client.all<PlatformSummary>("cli.platforms.list", {}, "Listing platforms");
  }

  /** The environments of a game (its slug or ID), production first. */
  async environments(game: string): Promise<GameEnvironment[]> {
    return (await this.client.all<Snake>("platforms.environments.list", { path: { platform: game } }, "Listing the game's environments")).map(environmentFromApi);
  }

  async createEnvironment(game: string, name: string): Promise<GameEnvironment> {
    const r = await this.call<{ environment: Snake }>("platforms.environments.create", `Creating ${name}`, { name }, { platform: game });
    return environmentFromApi(r.environment);
  }

  /** Asks for the deletion, or continues it. True once nothing is left. */
  async deleteEnvironment(game: string, name: string): Promise<boolean> {
    const r = await this.call<{ environment: { state: string } }>("platforms.environments.delete", `Deleting ${name}`, undefined, { platform: game, name });
    return r.environment.state === "deleted";
  }

  /** `platform`: a game's or an environment's ID or slug. */
  async connection(platform: string): Promise<Connection> {
    const r = await this.call<{ connection: Snake }>("platforms.connection.get", "Reading what an app connects with", undefined, { platform });
    return { publishableKey: r.connection.publishable_key as string, functionsUrl: r.connection.functions_url as string };
  }

  /** Deletes the calling CLI key. */
  async logout(): Promise<void> {
    await this.call("cli.logout", "Logging out");
  }

  /** Exchanges the device-flow session token for one CLI key per organization. */
  static async login(
    baseUrl: string,
    sessionToken: string,
    body: { hostname: string; cliVersion: string },
    fetchImpl: Fetch,
  ): Promise<LoginResponse> {
    const r = await new NexusApi(baseUrl, sessionToken, fetchImpl, "Run exwave login again.").call<Snake>("cli.login", "Logging in", {
      hostname: body.hostname,
      cli_version: body.cliVersion,
    });
    return {
      user: r.user as LoginResponse["user"],
      organizations: ((r.organizations as Snake[] | undefined) ?? []).map((o) => ({
        id: o.id as string,
        slug: o.slug as string,
        name: o.name as string,
        role: o.role as string,
        keyId: o.key_id as string,
        key: o.key as string,
        expiresAt: o.expires_at as string,
      })),
    };
  }
}
