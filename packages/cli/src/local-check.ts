import { DEFAULT_AUTH_MOCK_PORT, DEFAULT_FUNCTIONS_PORT, LOCAL_CHECK_TIMEOUT_MS } from "./constants.js";
import type { Fetch } from "./http.js";

/**
 * The CLI never starts a local server on its own. When an env points at the local auth
 * mock or the local `functions serve`, it only checks that they answer, and for which
 * platform, and warns otherwise (plan section 8).
 */

export interface LocalReference {
  kind: string;
  target: string;
  platformId: string;
  localPort?: number | null;
}

async function get(fetchImpl: Fetch, url: string, timeoutMs: number): Promise<Response | undefined> {
  try {
    return await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return undefined;
  }
}

/** The platform the auth mock on `port` serves, read from its seeded players. */
async function mockPlatform(fetchImpl: Fetch, port: number, timeoutMs: number): Promise<string | undefined> {
  const res = await get(fetchImpl, `http://localhost:${port}/__mock/players`, timeoutMs);
  if (!res?.ok) return undefined;
  try {
    const players = (await res.json()) as { id?: string }[];
    const id = players.find((p) => typeof p.id === "string")?.id;
    return id?.split(":")[1];
  } catch {
    return undefined;
  }
}

/** Checks the auth mock on `port`. Returns a warning, or undefined when it serves `platformId`. */
export async function checkAuthMock(
  fetchImpl: Fetch,
  port: number,
  platformId: string,
  envName: string,
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<string | undefined> {
  const res = await get(fetchImpl, `http://localhost:${port}/orbit/v1/platforms/${platformId}/config`, timeoutMs);
  if (!res) {
    return `The auth mock on port ${port} is not running, but env ${envName} uses it. Start it with: exwave auth serve --env ${envName}`;
  }
  if (res.ok) {
    try {
      const body = (await res.json()) as { platform_id?: string };
      if (!body.platform_id || body.platform_id.toLowerCase() === platformId.toLowerCase()) return undefined;
      return mismatch(port, body.platform_id, envName, platformId);
    } catch {
      return undefined;
    }
  }
  const code = await res
    .json()
    .then((b: { error?: unknown }) => b.error)
    .catch(() => undefined);
  if (res.status === 404 && code === "managed_auth_not_enabled") {
    const other = await mockPlatform(fetchImpl, port, timeoutMs);
    return mismatch(port, other ?? "another platform", envName, platformId);
  }
  return `Port ${port} answers (${res.status}), but not as the auth mock env ${envName} expects. Start it with: exwave auth serve --env ${envName}`;
}

function mismatch(port: number, served: string, envName: string, expected: string): string {
  return `The auth mock on port ${port} serves platform ${served}, but env ${envName} expects ${expected}. Restart it with: exwave auth serve --env ${envName}`;
}

/** Checks `exwave functions serve` on `port` through GET /_exwave/health. */
export async function checkFunctionsServe(
  fetchImpl: Fetch,
  port: number,
  platformId: string,
  envName: string,
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<string | undefined> {
  const res = await get(fetchImpl, `http://localhost:${port}/_exwave/health`, timeoutMs);
  if (!res?.ok) {
    return `exwave functions serve is not running on port ${port}, but env ${envName} uses it. Start it with: exwave functions serve --env ${envName}`;
  }
  try {
    const body = (await res.json()) as { platformId?: string };
    if (body.platformId && body.platformId.toLowerCase() !== platformId.toLowerCase()) {
      return `exwave functions serve on port ${port} serves platform ${body.platformId}, but env ${envName} expects ${platformId}. Restart it with: exwave functions serve --env ${envName}`;
    }
  } catch {
    // An older serve without the platform: nothing to compare.
  }
  return undefined;
}

/** Checks every distinct local auth and functions reference in parallel. */
export async function checkLocalReferences(
  fetchImpl: Fetch,
  refs: LocalReference[],
  envName: string,
  skip: { functions?: boolean } = {},
): Promise<string[]> {
  const seen = new Set<string>();
  const checks: Promise<string | undefined>[] = [];
  for (const r of refs) {
    if (r.target !== "local") continue;
    if (r.kind === "publishable_key") {
      const port = r.localPort ?? DEFAULT_AUTH_MOCK_PORT;
      const key = `auth:${port}:${r.platformId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      checks.push(checkAuthMock(fetchImpl, port, r.platformId, envName));
    } else if (r.kind === "functions_url" && !skip.functions) {
      const port = r.localPort ?? DEFAULT_FUNCTIONS_PORT;
      const key = `fn:${port}:${r.platformId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      checks.push(checkFunctionsServe(fetchImpl, port, r.platformId, envName));
    }
  }
  return (await Promise.all(checks)).filter((w): w is string => Boolean(w));
}
