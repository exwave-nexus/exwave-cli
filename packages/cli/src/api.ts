import { ApiClient } from "./client.js";
import { EDGE_RUNTIME_VERSION } from "./constants.js";
import type { Fetch } from "./http.js";

export interface FunctionSummary {
  name: string;
  active_deployment: Deployment | string | null;
  url?: string;
  verify_player?: boolean;
  description?: string | null;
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
  kind?: string;
  created_at?: string;
  created_by?: unknown;
  source_version?: string | null;
  url?: string;
}

export interface SecretSummary {
  name?: string;
  key?: string;
  updated_at?: string;
}

/** Exwave Functions' part of the developer API: `/v1/platforms/{platform}/functions/...`. */
export class FunctionsApi {
  private readonly client: ApiClient;
  constructor(
    baseUrl: string,
    apiKey: string,
    private readonly platform: string,
    fetchImpl: Fetch = fetch,
    onUnauthorized?: string,
  ) {
    this.client = new ApiClient(baseUrl, apiKey, fetchImpl, onUnauthorized);
  }

  listFunctions(): Promise<FunctionSummary[]> {
    return this.client.all("functions.list", { path: { platform: this.platform } }, "Listing functions");
  }

  listDeployments(name: string): Promise<Deployment[]> {
    return this.client.all("functions.deployments.list", { path: { platform: this.platform, name } }, `Listing deployments of ${name}`);
  }

  deploy(name: string, bundle: Uint8Array, digest: string, opts: { activate?: boolean; sourceVersion?: string } = {}): Promise<Deployment> {
    const headers: Record<string, string> = {
      "X-Exwave-Bundle-Digest": digest,
      "X-Exwave-Runtime-Version": EDGE_RUNTIME_VERSION,
    };
    if (opts.sourceVersion) headers["X-Exwave-Source-Version"] = opts.sourceVersion;
    return this.client.json<Deployment>(
      "functions.deployments.create",
      {
        path: { platform: this.platform, name },
        query: { activate: opts.activate === false ? "false" : undefined },
        headers,
        body: bundle,
        contentType: "application/octet-stream",
      },
      `Deploying ${name}`,
    );
  }

  activate(name: string, deploymentId: string): Promise<Deployment> {
    return this.client.json<Deployment>(
      "functions.deployments.activate",
      { path: { platform: this.platform, name, deployment_id: deploymentId } },
      `Activating ${deploymentId}`,
    );
  }

  async deleteFunction(name: string): Promise<void> {
    await this.client.call("functions.delete", { path: { platform: this.platform, name } }, `Deleting ${name}`);
  }

  listSecrets(): Promise<SecretSummary[]> {
    return this.client.all("functions.secrets.list", { path: { platform: this.platform } }, "Listing secrets");
  }

  async setSecret(key: string, value: string): Promise<void> {
    await this.client.call("functions.secrets.set", { path: { platform: this.platform, key }, body: { value } }, `Setting ${key}`);
  }

  async unsetSecret(key: string): Promise<void> {
    await this.client.call("functions.secrets.delete", { path: { platform: this.platform, key } }, `Removing ${key}`);
  }
}
