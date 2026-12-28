import { requirePageAccess } from "@/lib/page-access";

export default async function ImportInventoryLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePageAccess("inventory");
  return children;
}
