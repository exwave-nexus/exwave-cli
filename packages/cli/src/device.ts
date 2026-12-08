import { CLI_CLIENT_ID } from "./constants.js";
import { CliError } from "./errors.js";
import type { Fetch } from "./http.js";

/** Better Auth's Device Authorization plugin on the Nexus auth (RFC 8628). */

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

async function post(fetchImpl: Fetch, url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "exwave-cli" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new CliError(`Could not reach the Nexus sign-in service at ${new URL(url).origin} (${(e as Error).message}).`);
  }
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Not JSON.
  }
  return { status: res.status, body: parsed };
}

export async function requestDeviceCode(fetchImpl: Fetch, authUrl: string): Promise<DeviceCode> {
  const { status, body } = await post(fetchImpl, `${authUrl}/device/code`, { client_id: CLI_CLIENT_ID });
  if (status !== 200 || typeof body.device_code !== "string" || typeof body.user_code !== "string") {
    const reason = typeof body.error_description === "string" ? body.error_description : (body.error ?? body.message ?? `HTTP ${status}`);
    throw new CliError(`Could not start the login (${String(reason)}).`);
  }
  return body as unknown as DeviceCode;
}

/**
 * Polls the token endpoint until the user approves or denies, or the code expires.
 * Honours `slow_down` by adding 5 s to the interval (RFC 8628 section 3.5).
 */
export async function pollDeviceToken(
  fetchImpl: Fetch,
  authUrl: string,
  code: DeviceCode,
  sleep: (ms: number) => Promise<void>,
  now: () => number = Date.now,
): Promise<string> {
  let interval = Math.max(1, code.interval ?? 5);
  const deadline = now() + code.expires_in * 1000;
  for (;;) {
    await sleep(interval * 1000);
    if (now() > deadline) throw new CliError("The login code expired. Run exwave login again.");
    const { status, body } = await post(fetchImpl, `${authUrl}/device/token`, {
      grant_type: GRANT_TYPE,
      device_code: code.device_code,
      client_id: CLI_CLIENT_ID,
    });
    if (status === 200 && typeof body.access_token === "string") return body.access_token;
    switch (body.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval += 5;
        continue;
      case "access_denied":
        throw new CliError("The login was denied in the browser.");
      case "expired_token":
        throw new CliError("The login code expired. Run exwave login again.");
      default: {
        const reason = typeof body.error_description === "string" ? body.error_description : (body.error ?? `HTTP ${status}`);
        throw new CliError(`The login failed (${String(reason)}).`);
      }
    }
  }
}
