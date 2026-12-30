import { DEFAULT_AUTH_MOCK_PORT, DEFAULT_FUNCTIONS_PORT, LOCAL_CHECK_TIMEOUT_MS } from "./constants.js";
import type { Fetch } from "./http.js";

/**
 * The CLI never starts a local server on its own. With `--local` it only checks that the
 * auth mock and `functions serve` answer, and for which platform, and warns otherwise.
 */

const start = (command: string, envName: string | undefined) => `exwave ${command} serve${envName ? ` --env ${envName}` : ""}`;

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
  envName: string | undefined,
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<string | undefined> {
  const res = await get(fetchImpl, `http://localhost:${port}/orbit/v1/platforms/${platformId}/config`, timeoutMs);
  if (!res) {
    return `The auth mock on port ${port} is not running. Start it with: ${start("auth", envName)}`;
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
  return `Port ${port} answers (${res.status}), but not as the auth mock. Start it with: ${start("auth", envName)}`;
}

function mismatch(port: number, served: string, envName: string | undefined, expected: string): string {
  return `The auth mock on port ${port} serves platform ${served}, not ${expected}. Restart it with: ${start("auth", envName)}`;
}

/** Checks `exwave functions serve` on `port` through GET /_exwave/health. */
export async function checkFunctionsServe(
  fetchImpl: Fetch,
  port: number,
  platformId: string,
  envName: string | undefined,
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<string | undefined> {
  const res = await get(fetchImpl, `http://localhost:${port}/_exwave/health`, timeoutMs);
  if (!res?.ok) {
    return `exwave functions serve is not running on port ${port}. Start it with: ${start("functions", envName)}`;
  }
  try {
    const body = (await res.json()) as { platformId?: string };
    if (body.platformId && body.platformId.toLowerCase() !== platformId.toLowerCase()) {
      return `exwave functions serve on port ${port} serves platform ${body.platformId}, not ${platformId}. Restart it with: ${start("functions", envName)}`;
    }
  } catch {
    // An older serve without the platform: nothing to compare.
  }
  return undefined;
}
