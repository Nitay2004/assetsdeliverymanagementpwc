"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Bell, CheckCheck, Inbox } from "lucide-react";
import {
  getNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/app/actions/notifications";
import type { NotificationFeed, NotificationView } from "@/lib/notifications";
import { cn } from "@/lib/utils";

// A light poll keeps the bell honest without a websocket. The feed is small and
// indexed on (user_id, created_at), so this is a cheap query every minute.
const POLL_INTERVAL_MS = 60_000;

function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
}

function typeAccent(type: string): string {
  if (type === "ORDER_RTO") return "bg-rose-500";
  if (type === "EWAY_BILL_REQUESTED") return "bg-amber-500";
  if (type === "EWAY_BILL_GENERATED" || type === "DOCKET_ASSIGNED") return "bg-emerald-500";
  if (type.startsWith("REVERSE_PICKUP")) return "bg-violet-500";
  return "bg-sky-500";
}

export function NotificationBell({
  initialFeed,
}: {
  initialFeed: NotificationFeed;
}) {
  const router = useRouter();
  const [feed, setFeed] = useState<NotificationFeed>(initialFeed);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await getNotifications();
      setFeed(next);
    } catch {
      // A dropped poll is harmless; the next tick retries.
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  function toggleOpen() {
    const nextOpen = !open;
    setOpen(nextOpen);
    if (nextOpen) void refresh();
  }

  async function handleItemClick(item: NotificationView) {
    if (!item.readAt) {
      setFeed((current) => ({
        unreadCount: Math.max(0, current.unreadCount - 1),
        items: current.items.map((row) =>
          row.id === item.id ? { ...row, readAt: new Date().toISOString() } : row
        ),
      }));
      try {
        await markNotificationRead(item.id);
      } catch {
        // Keep the optimistic state; the next poll reconciles it.
      }
    }
    setOpen(false);
    if (item.href) router.push(item.href);
  }

  async function handleMarkAll() {
    if (feed.unreadCount === 0 || busy) return;
    setBusy(true);
    const now = new Date().toISOString();
    const previous = feed;
    setFeed((current) => ({
      unreadCount: 0,
      items: current.items.map((row) => (row.readAt ? row : { ...row, readAt: now })),
    }));
    try {
      await markAllNotificationsRead();
    } catch {
      setFeed(previous);
    } finally {
      setBusy(false);
    }
  }

  const { unreadCount, items } = feed;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={toggleOpen}
        aria-label={unreadCount > 0 ? `${unreadCount} unread notifications` : "Notifications"}
        aria-expanded={open}
        className="relative flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Bell className="size-[18px]" />
        {unreadCount > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-bold leading-none text-white shadow-sm">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-[min(22rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl animate-in fade-in slide-in-from-top-2">
          <div className="flex items-center justify-between border-b px-3 py-2.5">
            <div className="flex items-center gap-2">
              <p className="text-sm font-semibold text-foreground">Notifications</p>
              {unreadCount > 0 && (
                <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold text-primary">
                  {unreadCount} new
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={handleMarkAll}
              disabled={unreadCount === 0 || busy}
              className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <CheckCheck className="size-3.5" />
              Mark all read
            </button>
          </div>

          <div className="max-h-[min(24rem,60vh)] overflow-y-auto">
            {items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <Inbox className="size-8 text-muted-foreground/40" />
                <p className="text-sm text-muted-foreground">You&apos;re all caught up.</p>
              </div>
            ) : (
              <ul className="divide-y divide-border/60">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => handleItemClick(item)}
                      className={cn(
                        "flex w-full gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/60",
                        !item.readAt && "bg-primary/[0.04]"
                      )}
                    >
                      <span
                        className={cn(
                          "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                          item.readAt ? "bg-border" : typeAccent(item.type)
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block text-[13px] leading-snug text-foreground",
                            !item.readAt && "font-semibold"
                          )}
                        >
                          {item.title}
                        </span>
                        {item.body && (
                          <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                            {item.body}
                          </span>
                        )}
                        <span
                          className="mt-1 block text-[10px] text-muted-foreground/70"
                          suppressHydrationWarning
                        >
                          {relativeTime(item.createdAt)}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
