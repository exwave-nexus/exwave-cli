import { EDGE_RUNTIME_VERSION } from "./constants.js";
import { authHeaders, errorFromResponse, type Fetch } from "./http.js";

export interface FunctionSummary {
  name: string;
  active_deployment: Deployment | string | null;
  url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface Deployment {
  id: string;
  function?: string;
  version: number;
  digest: string;
  size?: number;
  active: boolean;
  created_at?: string;
  created_by?: string;
  source_version?: string | null;
  url?: string;
}

export interface SecretSummary {
  name: string;
  updated_at?: string;
}

/** Client for the Exwave Functions management API (deploy-api.md). */
export class FunctionsApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly platform: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, what: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { ...authHeaders(this.apiKey, this.platform), ...init.headers },
      body: init.body,
    });
    if (!res.ok) throw await errorFromResponse(res, what);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async listFunctions(): Promise<FunctionSummary[]> {
    const body = await this.call<{ functions: FunctionSummary[] } | FunctionSummary[]>("GET", "/v1/functions", "Listing functions");
    return Array.isArray(body) ? body : body.functions;
  }

  async listDeployments(name: string): Promise<Deployment[]> {
    const body = await this.call<{ deployments: Deployment[] } | Deployment[]>(
      "GET",
      `/v1/functions/${encodeURIComponent(name)}/deployments`,
      `Listing deployments of ${name}`,
    );
    return Array.isArray(body) ? body : body.deployments;
  }

  deploy(
    name: string,
    bundle: Uint8Array,
    digest: string,
    opts: { activate?: boolean; sourceVersion?: string } = {},
  ): Promise<Deployment> {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "x-exwave-bundle-digest": digest,
      "x-exwave-runtime-version": EDGE_RUNTIME_VERSION,
    };
    if (opts.sourceVersion) headers["x-exwave-source-version"] = opts.sourceVersion;
    const query = opts.activate === false ? "?activate=false" : "";
    return this.call<Deployment>("POST", `/v1/functions/${encodeURIComponent(name)}/deployments${query}`, `Deploying ${name}`, {
      body: bundle as unknown as BodyInit,
      headers,
    });
  }

  activate(name: string, deploymentId: string): Promise<Deployment> {
    return this.call<Deployment>(
      "POST",
      `/v1/functions/${encodeURIComponent(name)}/deployments/${encodeURIComponent(deploymentId)}/activate`,
      `Activating ${deploymentId}`,
    );
  }

  deleteFunction(name: string): Promise<void> {
    return this.call<void>("DELETE", `/v1/functions/${encodeURIComponent(name)}`, `Deleting ${name}`);
  }

  async listSecrets(): Promise<SecretSummary[]> {
    const body = await this.call<{ secrets: SecretSummary[] } | SecretSummary[]>("GET", "/v1/secrets", "Listing secrets");
    return Array.isArray(body) ? body : body.secrets;
  }

  setSecret(key: string, value: string): Promise<void> {
    return this.call<void>("PUT", `/v1/secrets/${encodeURIComponent(key)}`, `Setting ${key}`, {
      body: JSON.stringify({ value }),
      headers: { "content-type": "application/json" },
    });
  }

  unsetSecret(key: string): Promise<void> {
    return this.call<void>("DELETE", `/v1/secrets/${encodeURIComponent(key)}`, `Removing ${key}`);
  }
}
