import { getSession } from "@/lib/auth";
import { logoutAction } from "@/app/actions/logout";
import { redirect } from "next/navigation";
import { UserAvatar } from "./user-avatar";
import { AddButton } from "./add-button";
import { GlobalSearch } from "./global-search";
import { ScrambleText } from "./scramble-text";
import { NotificationBell } from "./notification-bell";
import { getNotificationFeed } from "@/lib/notifications";

export async function Header() {
  const user = await getSession();

  if (!user) {
    redirect("/api/auth/clear-session");
  }

  const notificationFeed = await getNotificationFeed(user.id).catch((error) => {
    // The bell must never take the dashboard down if the table is unavailable
    // during a rollout window; render an empty feed instead.
    console.error("[header] notification feed failed", { error });
    return { items: [], unreadCount: 0 };
  });

  return (
    <header className="relative z-30 h-14 sm:h-16 glass flex items-center justify-between px-3 sm:px-6 shadow-sm border-b-0 gap-2 sm:gap-4">
      <div className="flex items-center gap-4 shrink-0 pl-10 md:pl-0">
        <h2 className="text-base sm:text-lg font-semibold tracking-tight text-foreground hidden sm:block">
          <ScrambleText text="Asset Management Portal" duration={3000} />
        </h2>
      </div>

      <GlobalSearch />

      <div className="flex items-center gap-3 shrink-0">
        {user.role === "ADMIN" && <AddButton />}
        <NotificationBell initialFeed={notificationFeed} />
        <UserAvatar
          user={{ email: user.email, role: user.role, name: user.name }}
          logoutAction={logoutAction}
        />
      </div>
    </header>
  );
}
