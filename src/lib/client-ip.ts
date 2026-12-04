/**
 * Resolve the client IP from proxy headers.
 *
 * The app sits behind Nginx. Nginx must overwrite X-Forwarded-For with the
 * remote address (see deploy/nginx.conf), but we still prefer X-Real-IP and,
 * for a forwarded chain, take the last hop rather than the first. A client can
 * always prepend its own X-Forwarded-For value; the first entry is therefore
 * not trustworthy for rate limiting.
 */
export function getClientIp(headers: { get(name: string): string | null }): string {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }

  return "unknown";
}
