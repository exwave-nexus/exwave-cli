import { ApiClient } from "./client.js";
import { CliError } from "./errors.js";
import type { Fetch } from "./http.js";

/** The CLI's view of Nexus's `/v1` answers (camelCase inside the CLI). */

export type ReferenceKind = "publishable_key" | "functions_url" | "postgresql_url";
export type ReferenceTarget = "exwave" | "local";

export interface EnvironmentReference {
  variableName: string;
  kind: ReferenceKind;
  platform: { id: string; slug: string };
  target: ReferenceTarget;
  localPort?: number | null;
  postgresqlRole?: "owner" | "app" | "read_only" | null;
}

export interface EnvironmentSummary {
  id: string;
  name: string;
  owner: "user" | "org";
  description?: string | null;
  isOrgDefault: boolean;
  isUserDefault: boolean;
  usable: boolean;
  /** Names the first reference the caller cannot resolve. A string or an object. */
  unusableReason?: unknown;
  references: EnvironmentReference[];
}

export interface ResolvedVariable {
  name: string;
  value: string;
  kind: ReferenceKind;
  platformId: string;
  target: ReferenceTarget;
  localPort?: number | null;
  postgresqlRole?: string | null;
}

export interface ResolvedEnvironment {
  environment: { id: string; name: string; owner: "user" | "org" };
  variables: ResolvedVariable[];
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

/** Text for an env's `unusableReason`, whichever shape Nexus sends. */
export function describeUnusable(reason: unknown): string {
  if (!reason) return "a reference you cannot resolve";
  if (typeof reason === "string") return reason;
  if (typeof reason === "object") {
    const r = reason as Record<string, unknown>;
    const name = r.variableName ?? r.variable_name ?? r.reference;
    const msg = r.message ?? r.reason ?? r.code;
    if (name && msg) return `${String(name)}: ${String(msg)}`;
    if (name) return `${String(name)} cannot be resolved`;
    if (msg) return String(msg);
  }
  return JSON.stringify(reason);
}

type Snake = Record<string, unknown>;

function reference(r: Snake): EnvironmentReference {
  return {
    variableName: r.variable_name as string,
    kind: r.kind as ReferenceKind,
    platform: r.platform as { id: string; slug: string },
    target: r.target as ReferenceTarget,
    localPort: (r.local_port as number | null | undefined) ?? null,
    postgresqlRole: (r.postgresql_role as EnvironmentReference["postgresqlRole"]) ?? null,
  };
}

/** `/v1/environments` uses `organization` where the CLI says `org`. */
function owner(o: unknown): "user" | "org" {
  return o === "user" ? "user" : "org";
}

export function environmentFromApi(e: Snake): EnvironmentSummary {
  return {
    id: e.id as string,
    name: e.name as string,
    owner: owner(e.owner),
    description: (e.description as string | null | undefined) ?? null,
    isOrgDefault: Boolean(e.is_org_default),
    isUserDefault: Boolean(e.is_user_default),
    usable: e.usable !== false,
    unusableReason: e.unusable_reason,
    references: ((e.references as Snake[] | undefined) ?? []).map(reference),
  };
}

/**
 * Nexus's part of the developer API (`/v1/me`, `/v1/platforms`, `/v1/environments`,
 * `/v1/cli/login`) on api.exwave.net. One client per credential: one CLI key per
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

  private async call<T>(id: string, what: string, body?: unknown): Promise<T> {
    try {
      return await this.client.json<T>(id, { body }, what);
    } catch (e) {
      // Nexus names the variable an error is about (environment_not_usable, postgresql_not_found).
      const d = (e as CliError).apiError?.details as { variable_name?: unknown } | undefined;
      if (e instanceof CliError && typeof d?.variable_name === "string") e.message = `${e.message} (variable ${d.variable_name})`;
      if (e instanceof CliError && e.apiError?.status) Object.assign(e, { status: e.apiError.status });
      throw e;
    }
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

  async environments(): Promise<EnvironmentSummary[]> {
    return (await this.client.all<Snake>("cli.environments.list", {}, "Listing environments")).map(environmentFromApi);
  }

  async resolve(body: { name?: string; command: string; cliVersion: string; hostname: string }): Promise<ResolvedEnvironment> {
    const r = await this.call<Snake>(
      "cli.environments.resolve",
      body.name ? `Resolving env ${body.name}` : "Resolving the default env",
      { name: body.name, command: body.command, cli_version: body.cliVersion, hostname: body.hostname },
    );
    const e = r.environment as Snake;
    return {
      environment: { id: e.id as string, name: e.name as string, owner: owner(e.owner) },
      variables: ((r.variables as Snake[] | undefined) ?? []).map((v) => ({
        name: v.name as string,
        value: v.value as string,
        kind: v.kind as ReferenceKind,
        platformId: v.platform_id as string,
        target: v.target as ReferenceTarget,
        localPort: (v.local_port as number | null | undefined) ?? null,
        postgresqlRole: (v.postgresql_role as string | null | undefined) ?? null,
      })),
    };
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
