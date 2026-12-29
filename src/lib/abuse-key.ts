import { createHash } from "crypto";

/**
 * Stable, non-reversible identity for rate-limit keys. Session tokens, API
 * keys and opaque identifiers never appear in the counter table or in logs.
 *
 * Kept free of `next/headers` so both proxy.ts and Server Actions / route
 * handlers can build identical counter keys.
 */
export function hashAbuseIdentity(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function abuseKey(scope: string, identity: string, ip: string): string {
  return `abuse:${scope}:${hashAbuseIdentity(identity)}:${ip}`;
}
