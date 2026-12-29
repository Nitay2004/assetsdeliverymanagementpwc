import { headers } from "next/headers";
import { getClientIp } from "@/lib/client-ip";
import { abuseKey } from "@/lib/abuse-key";
import { checkRateLimit, resetRateLimit } from "@/lib/rate-limit";

export { hashAbuseIdentity } from "@/lib/abuse-key";

export const ABUSE_WINDOW_MS = 15 * 60 * 1000;

export interface AbuseDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

async function scopedAbuseKey(scope: string, identity: string): Promise<string> {
  return abuseKey(scope, identity, getClientIp(await headers()));
}

/**
 * Per-flow abuse budget for security-sensitive actions.
 *
 * Identity is hashed and combined with the client IP. Fail closed: the action
 * is refused if the shared counter store cannot be reached, because allowing
 * an uncounted attempt would turn a database hiccup into a rate-limit bypass.
 */
export async function checkAbuseBudget(
  scope: string,
  identity: string,
  maxRequests: number,
  windowMs: number = ABUSE_WINDOW_MS,
): Promise<AbuseDecision> {
  try {
    const decision = await checkRateLimit(
      await scopedAbuseKey(scope, identity),
      maxRequests,
      windowMs,
    );
    return {
      allowed: decision.allowed,
      retryAfterSeconds: decision.retryAfterSeconds,
    };
  } catch (error) {
    console.error("[rate-limit] abuse check unavailable", { scope, error });
    return { allowed: false, retryAfterSeconds: 60 };
  }
}

export async function allowAbuseBudget(
  scope: string,
  identity: string,
  maxRequests: number,
  windowMs: number = ABUSE_WINDOW_MS,
): Promise<boolean> {
  return (await checkAbuseBudget(scope, identity, maxRequests, windowMs)).allowed;
}

/** Clears a successful flow's earlier attempts so normal users are not penalised. */
export async function resetAbuseBudget(
  scope: string,
  identity: string,
  windowMs: number = ABUSE_WINDOW_MS,
): Promise<void> {
  try {
    await resetRateLimit(await scopedAbuseKey(scope, identity), windowMs);
  } catch (error) {
    console.error("[rate-limit] abuse reset unavailable", { scope, error });
  }
}
