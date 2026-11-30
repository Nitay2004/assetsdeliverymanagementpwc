"use server";

import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { requirePermission } from "@/lib/permissions";
import { revalidatePath } from "next/cache";
import { syncOrderTrackingStatus } from "@/lib/order-sync";
import { orderTransitionError } from "@/lib/order-status";
import { validateEwayBillNumber } from "@/lib/eway-bill";
import { actionFailure, actionSuccess, type ActionResult } from "@/lib/action-result";

export async function updateOrderFinance(
  orderId: string,
  data: {
    clientName?: string;
    deliveryLocation?: string;
    totalQuantity?: number;
    dcNumber?: string;
    invoiceNumber?: string;
    status?: string;
  }
) {
  const user = await getSession();
  requirePermission(user, "finance", "canEdit");

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new Error("Order not found.");

  if (data.status !== undefined) {
    const transitionError = orderTransitionError(order.status, data.status);
    if (transitionError) throw new Error(transitionError);
  }
  if (data.totalQuantity !== undefined && (!Number.isInteger(data.totalQuantity) || data.totalQuantity < 1)) {
    throw new Error("Total quantity must be a whole number of at least 1.");
  }

  const updateData: Record<string, unknown> = {};
  if (data.clientName !== undefined) updateData.clientName = data.clientName;
  if (data.deliveryLocation !== undefined) updateData.deliveryLocation = data.deliveryLocation;
  if (data.totalQuantity !== undefined) updateData.totalQuantity = data.totalQuantity;
  if (data.dcNumber !== undefined) updateData.dcNumber = data.dcNumber;
  if (data.invoiceNumber !== undefined) updateData.invoiceNumber = data.invoiceNumber;
  if (data.status !== undefined) updateData.status = data.status;

  await prisma.order.update({
    where: { id: orderId },
    data: updateData,
  });

  if (data.status) {
    await syncOrderTrackingStatus(orderId, data.status);
  }

  revalidatePath("/dashboard/finance");
}

export async function deleteOrder(orderId: string) {
  const user = await getSession();
  requirePermission(user, "finance", "canDelete");
  throw new Error("Order deletion is disabled for compliance. Use soft-delete/audit workflow.");
}

export async function generateEwayBill(
  orderId: string,
  ewayBillNumber: string,
  ewayBillDocumentUrl?: string | null
): Promise<ActionResult> {
  try {
    const user = await getSession();
    requirePermission(user, "finance", "canCreate");

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { dockets: { orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 1 } },
    });
    if (!order) return actionFailure("Order not found.");

    const docket = order.dockets[0];
    if (!docket) return actionFailure("No docket found for this order. Add/assign a docket before generating the E-Way Bill.");

    const trimmedNumber = ewayBillNumber.trim();
    const formatError = validateEwayBillNumber(trimmedNumber);
    if (formatError) return actionFailure(formatError);

    const isRto = order.status === "RTO_EWAY_BILL_REQUESTED";
    const targetStatus = isRto ? "RTO_EWAY_BILL_GENERATED" : "EWAY_BILL_GENERATED";
    const transitionError = orderTransitionError(order.status, targetStatus);
    if (transitionError) return actionFailure(transitionError);

    const duplicate = await prisma.docket.findFirst({
      where: { ewayBillNumber: trimmedNumber, id: { not: docket.id } },
      select: { id: true },
    });
    if (duplicate) return actionFailure("E-Way Bill number already exists.");

    await prisma.$transaction(async (tx) => {
      await tx.docket.update({
        where: { id: docket.id },
        data: { ewayBillNumber: trimmedNumber, ewayBillDocumentUrl: ewayBillDocumentUrl ?? null },
      });

      const claimed = await tx.order.updateMany({
        where: { id: orderId, status: order.status },
        data: { status: targetStatus },
      });
      if (claimed.count === 0) {
        throw new Error("Order status changed by another user. Please refresh and try again.");
      }
    });

    await syncOrderTrackingStatus(orderId, targetStatus);

    revalidatePath("/dashboard/finance");
    revalidatePath("/dashboard/logistics");
    return actionSuccess();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Unauthorized" || message === "Permission denied") {
      return actionFailure(message);
    }
    console.error("[generateEwayBill] failed", { orderId, error });
    return actionFailure("Could not generate E-Way Bill. Check the server log for details.");
  }
}
