import { redirect } from "next/navigation";
import { requireAdminPage } from "@/lib/page-access";

export default async function AdminPage() {
  await requireAdminPage();
  redirect("/dashboard/admin/users");
}
