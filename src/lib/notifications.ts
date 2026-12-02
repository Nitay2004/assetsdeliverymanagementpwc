import type { UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// Phase 1 keeps notifications event-based: every row is written from the
// business action that caused it. There is no websocket or cron here — the bell
// polls the feed instead, so a missed notification is just a row the user reads
// on their next refresh.
export type NotificationType =
  | "DOCKET_ASSIGNED"
  | "EWAY_BILL_REQUESTED"
  | "EWAY_BILL_GENERATED"
  | "ORDER_DISPATCHED"
  | "ORDER_RTO"
  | "REVERSE_PICKUP_CREATED"
  | "REVERSE_PICKUP_PARTNER_ASSIGNED"
  | "REVERSE_PICKUP_PICKED_UP";

export interface NotificationPayload {
  type: NotificationType;
  title: string;
  body?: string | null;
  href?: string | null;
  dedupeKey?: string | null;
}

export interface NotificationView {
  id: string;
  type: string;
  title: string;
  body: string | null;
  href: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationFeed {
  items: NotificationView[];
  unreadCount: number;
}

const FEED_LIMIT = 20;

/**
 * Fans a notification out to every active user holding one of `roles`.
 *
 * Deliberately best-effort: a notification is a side effect of the business
 * action, never part of its transaction. If this throws, the caller's action
 * must still succeed, so failures are logged and swallowed here.
 */
export async function notifyRoles(
  roles: UserRole[],
  payload: NotificationPayload
): Promise<void> {
  try {
    const users = await prisma.user.findMany({
      where: { role: { in: roles }, isActive: true },
      select: { id: true },
    });
    if (users.length === 0) return;

    await prisma.notification.createMany({
      data: users.map((user) => ({
        userId: user.id,
        type: payload.type,
        title: payload.title,
        body: payload.body ?? null,
        href: payload.href ?? null,
        dedupeKey: payload.dedupeKey ?? null,
      })),
      // The (user_id, dedupe_key) unique index turns a retried action into a
      // no-op instead of a duplicate bell entry.
      skipDuplicates: true,
    });
  } catch (error) {
    console.error("[notifications] fan-out failed", { type: payload.type, error });
  }
}

/**
 * Notifies one specific user. Used for "your request was raised" confirmations
 * where the actor is not necessarily in the role that owns the next step.
 */
export async function notifyUser(
  userId: string,
  payload: NotificationPayload
): Promise<void> {
  try {
    await prisma.notification.createMany({
      data: [
        {
          userId,
          type: payload.type,
          title: payload.title,
          body: payload.body ?? null,
          href: payload.href ?? null,
          dedupeKey: payload.dedupeKey ?? null,
        },
      ],
      skipDuplicates: true,
    });
  } catch (error) {
    console.error("[notifications] user fan-out failed", { type: payload.type, error });
  }
}

export async function getNotificationFeed(
  userId: string,
  limit = FEED_LIMIT
): Promise<NotificationFeed> {
  const [rows, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);

  return {
    unreadCount,
    items: rows.map((row) => ({
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      href: row.href,
      readAt: row.readAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}
