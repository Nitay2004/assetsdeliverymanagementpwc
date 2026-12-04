import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeTables } from "@/lib/runtime-tables";
import { getClientIp } from "@/lib/client-ip";

export interface AuditEvent {
  action: string;
  actorUserId?: string | null;
  actorEmail?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Append an entry to the audit trail. Logging must never break the action being
 * audited, so database problems are reported to the server log and swallowed.
 * Never put secrets (passwords, tokens, TOTP codes) in `metadata`.
 */
export async function recordAuditEvent(event: AuditEvent): Promise<void> {
  try {
    await ensureRuntimeTables();

    let ip: string | null = null;
    try {
      ip = getClientIp(await headers());
    } catch {
      // Outside a request scope (script/test); leave the IP empty.
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO "audit_logs"
         ("actor_user_id", "actor_email", "action", "target_type", "target_id", "ip", "metadata")
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      event.actorUserId ?? null,
      event.actorEmail ?? null,
      event.action,
      event.targetType ?? null,
      event.targetId ?? null,
      ip,
      event.metadata ? JSON.stringify(event.metadata) : null,
    );
  } catch (error) {
    console.error("[audit] failed to record event", { action: event.action, error });
  }
}
