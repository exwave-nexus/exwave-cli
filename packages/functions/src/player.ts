import type { Player } from "./types.js";

export const PLAYER_HEADER = "x-exwave-player";

export function base64UrlDecode(input: string): string {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function base64UrlEncode(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Reads the player the router verified. The router strips any `x-exwave-*` header a
 * caller sends, so this header can only come from Exwave.
 */
export function parsePlayerHeader(value: string | null): Player | null {
  if (!value) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(base64UrlDecode(value));
  } catch {
    throw new Error("Malformed x-exwave-player header.");
  }
  if (!raw || typeof raw !== "object") throw new Error("Malformed x-exwave-player header.");
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.platform_id !== "string") {
    throw new Error("Malformed x-exwave-player header.");
  }
  return {
    id: r.id,
    method: typeof r.method === "string" ? r.method : "unknown",
    platformId: r.platform_id,
    anonymous: r.anonymous === true,
    claims: r.claims && typeof r.claims === "object" ? (r.claims as Record<string, unknown>) : {},
  };
}

export function encodePlayerHeader(player: Player): string {
  return base64UrlEncode(
    JSON.stringify({
      id: player.id,
      method: player.method,
      platform_id: player.platformId,
      anonymous: player.anonymous,
      claims: player.claims,
    }),
  );
}
