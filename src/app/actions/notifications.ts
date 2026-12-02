"use server";

import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import {
  getNotificationFeed,
  type NotificationFeed,
} from "@/lib/notifications";

// Read-only feed used by the header bell. Returning an empty feed instead of
// throwing keeps a signed-out or expired session from turning a poll into an
// error toast.
export async function getNotifications(): Promise<NotificationFeed> {
  const user = await getSession();
  if (!user) return { items: [], unreadCount: 0 };

  try {
    return await getNotificationFeed(user.id);
  } catch (error) {
    // A missing table during a rollout, or a transient DB error, should leave
    // the bell empty instead of failing the poll request.
    console.error("[notifications] feed failed", { error });
    return { items: [], unreadCount: 0 };
  }
}

export async function markNotificationRead(id: string): Promise<void> {
  const user = await getSession();
  if (!user) return;

  try {
    // Scoped by userId so a forged id cannot mark another user's row read.
    await prisma.notification.updateMany({
      where: { id, userId: user.id, readAt: null },
      data: { readAt: new Date() },
    });
  } catch (error) {
    console.error("[notifications] mark read failed", { error });
  }
}

export async function markAllNotificationsRead(): Promise<void> {
  const user = await getSession();
  if (!user) return;

  try {
    await prisma.notification.updateMany({
      where: { userId: user.id, readAt: null },
      data: { readAt: new Date() },
    });
  } catch (error) {
    console.error("[notifications] mark all read failed", { error });
  }
}
