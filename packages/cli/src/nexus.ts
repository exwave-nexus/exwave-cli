import { CliError } from "./errors.js";
import { errorFromResponse, type Fetch } from "./http.js";

/** Types of the Nexus CLI API, `/api/cli/v1` (plan section 6). */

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

/** One Nexus CLI API client per credential (one CLI key per organization, or EXWAVE_API_KEY). */
export class NexusApi {
  constructor(
    private readonly baseUrl: string,
    private readonly key: string,
    private readonly fetchImpl: Fetch,
    /** Added to 401 errors: how to get a fresh credential. */
    private readonly onUnauthorized = "Run: exwave login",
  ) {}

  private async call<T>(method: string, path: string, what: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/cli/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.key}`,
          "user-agent": "exwave-cli",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new CliError(`${what} failed: could not reach Nexus at ${this.baseUrl} (${(e as Error).message}).`);
    }
    if (res.status === 401) {
      const err = await errorFromResponse(res, what);
      throw Object.assign(new CliError(`${err.message} ${this.onUnauthorized}`), { status: 401 });
    }
    if (!res.ok) {
      // Nexus names the variable an error is about (environment_not_usable, postgresql_not_found).
      const variableName = await res
        .clone()
        .json()
        .then((b: { variableName?: unknown }) => (typeof b.variableName === "string" ? b.variableName : undefined))
        .catch(() => undefined);
      const err = await errorFromResponse(res, what);
      if (variableName) err.message = `${err.message} (variable ${variableName})`;
      throw Object.assign(err, { status: res.status });
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  me(): Promise<Me> {
    return this.call("GET", "/me", "Reading your identity");
  }

  async platforms(): Promise<PlatformSummary[]> {
    return (await this.call<{ platforms: PlatformSummary[] }>("GET", "/platforms", "Listing platforms")).platforms;
  }

  async environments(): Promise<EnvironmentSummary[]> {
    return (await this.call<{ environments: EnvironmentSummary[] }>("GET", "/environments", "Listing environments"))
      .environments;
  }

  resolve(body: { name?: string; command: string; cliVersion: string; hostname: string }): Promise<ResolvedEnvironment> {
    return this.call("POST", "/environments/resolve", body.name ? `Resolving env ${body.name}` : "Resolving the default env", body);
  }

  /** Deletes the calling CLI key. */
  logout(): Promise<void> {
    return this.call("DELETE", "/login", "Logging out");
  }

  /** Exchanges the device-flow session token for one CLI key per organization. */
  static async login(
    baseUrl: string,
    sessionToken: string,
    body: { hostname: string; cliVersion: string },
    fetchImpl: Fetch,
  ): Promise<LoginResponse> {
    return new NexusApi(baseUrl, sessionToken, fetchImpl, "Run exwave login again.").call("POST", "/login", "Logging in", body);
  }
}
