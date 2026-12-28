import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { canViewModule, type ModuleId } from "@/lib/permissions";

// Proxy is an optimistic gate only (Next.js docs: "Proxy is not an authorization
// boundary"). Every dashboard page/layout that renders module data must verify
// the database-backed session and module permission on the server itself.
export async function requirePageAccess(moduleId: ModuleId) {
  const user = await getSession();
  if (!user) redirect("/");
  if (!canViewModule(user.permissions, user.role, moduleId)) {
    redirect("/dashboard");
  }
  return user;
}

export async function requireAdminPage() {
  const user = await requirePageAccess("admin");
  if (user.role !== "ADMIN") redirect("/dashboard");
  return user;
}
