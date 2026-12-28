import { requirePageAccess } from "@/lib/page-access";

export default async function ImportReversePickupLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePageAccess("reverse-pickup");
  return children;
}
