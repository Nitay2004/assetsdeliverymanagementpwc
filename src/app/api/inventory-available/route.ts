import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canViewModule } from "@/lib/permissions";

export async function GET() {
  const user = await getSession();
  if (
    !user ||
    !(
      canViewModule(user.permissions, user.role, "inventory") ||
      canViewModule(user.permissions, user.role, "warehouse") ||
      canViewModule(user.permissions, user.role, "provisioning")
    )
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const items = await prisma.inventoryItem.findMany({
    where: { status: { in: ["ASSET_RETURN_TO_WAREHOUSE", "PROVISION_PENDING"] } },
    select: {
      id: true,
      serialNumber: true,
      model: true,
      status: true,
      employeeName: true,
      invoicingWarehouse: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({ items });
}
