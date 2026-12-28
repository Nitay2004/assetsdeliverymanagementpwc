import { requirePageAccess } from "@/lib/page-access";

// The add page is a Client Component, so enforce module authorization in this
// Server Component layout (Proxy alone is not an authorization boundary).
export default async function AddInventoryLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePageAccess("inventory");
  return children;
}
