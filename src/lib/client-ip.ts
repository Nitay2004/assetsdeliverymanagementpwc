import { isIP } from "net";
import { timingSafeEqual } from "crypto";

/**
 * Sentinel used when the immediate proxy peer could not be authenticated.
 * Callers must not treat this as a real client IP or use it as a shared global
 * chokepoint; identity-based budgets carry the throttling in that case.
 */
export const UNTRUSTED_IP = "untrusted";

/**
 * Resolve the client IP without trusting attacker-controlled forwarding
 * headers merely because they exist.
 *
 * Next.js self-hosting only fills `x-forwarded-for` from the socket peer when
 * the header is absent (`base-server.js`: `??=`), so a direct caller can set
 * any X-Real-IP / X-Forwarded-For value. Forwarding headers are therefore
 * honoured only when the immediate proxy authenticates with the shared secret
 * injected by our Nginx tier (and, if configured, appears in
 * TRUSTED_PROXY_IPS). Otherwise UNTRUSTED_IP is returned.
 *
 * Required Nginx settings when TRUSTED_PROXY_SECRET is configured:
 *   proxy_set_header X-Trusted-Proxy-Secret "<same secret>";
 *   proxy_set_header X-Proxy-Peer $server_addr;
 *   proxy_set_header X-Real-IP $remote_addr;
 *   proxy_set_header X-Forwarded-For $remote_addr;
 * And pass TRUSTED_PROXY_SECRET through docker-compose `environment`.
 */
export function getClientIp(headers: { get(name: string): string | null }): string {
  if (!isAuthenticatedProxy(headers)) return UNTRUSTED_IP;

  const realIp = normalizeIp(headers.get("x-real-ip"));
  if (realIp) return realIp;

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map(h => h.trim()).filter(Boolean);
    const last = normalizeIp(hops[hops.length - 1]);
    if (last) return last;
  }

  return UNTRUSTED_IP;
}

function isAuthenticatedProxy(headers: { get(name: string): string | null }): boolean {
  const secret = process.env.TRUSTED_PROXY_SECRET;
  // A weak or missing secret means no proxy can prove its identity.
  if (!secret || secret.length < 16) return false;

  const provided = headers.get("x-trusted-proxy-secret") ?? "";
  const expectedBuf = Buffer.from(secret);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return false;
  }

  // Optional allowlist of immediate proxy peers, supplied by the authenticated
  // proxy itself in x-proxy-peer. Never derived from client-controlled headers.
  const allowlist = process.env.TRUSTED_PROXY_IPS;
  if (allowlist) {
    const peer = normalizeIp(headers.get("x-proxy-peer"));
    if (!peer) return false;
    const trusted = allowlist.split(",").map(s => normalizeIp(s)).filter(Boolean);
    if (!trusted.includes(peer)) return false;
  }

  return true;
}

function normalizeIp(value: string | undefined | null): string | null {
  if (!value) return null;
  let ip = value.trim();
  // Strip IPv4-mapped IPv6 prefix so keys stay stable across nginx versions.
  if (ip.toLowerCase().startsWith("::ffff:")) ip = ip.slice(7);
  // Strip IPv6 zone id if present.
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  return isIP(ip) !== 0 ? ip : null;
}
