import { requirePageAccess } from "@/lib/page-access";

export default async function ImportProvisioningLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePageAccess("provisioning");
  return children;
}
