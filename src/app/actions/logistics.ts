"use server";

import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { requirePermission } from "@/lib/permissions";
import { revalidatePath } from "next/cache";
import { syncOrderTrackingStatus } from "@/lib/order-sync";
import {
  isLogisticsOwnedOrderTransition,
  isValidOrderStatus,
  orderTransitionError,
  DOCKET_EDITABLE_STATUSES,
} from "@/lib/order-status";
import { validateEwayBillNumber } from "@/lib/eway-bill";
import { materializeDeliveredInventoryOrders } from "@/lib/inventory-order-materialize";
import { syncOrderDocumentsToInventory } from "@/lib/document-sync";
import { notifyRoles } from "@/lib/notifications";
import {
  ActionFailure,
  actionFailure,
  actionSuccess,
  failWith,
  type ActionResult,
} from "@/lib/action-result";

export async function markAsRto(
  orderId: string,
  data: {
    warehouseId: string;
    receivedBy: string;
    rtoDocketNumber: string;
  }
) {
  const user = await getSession();
  requirePermission(user, "logistics", "canCreate");

  const rtoDocketNumber = data.rtoDocketNumber?.trim();
  if (!rtoDocketNumber) throw new Error("RTO docket number is required.");

  await prisma.$transaction(async (tx) => {
    // Claim the transition first. A double submit or two operators working the
    // same row will make exactly one of these update exactly one row; the other
    // gets zero and must not create a second RTO record/docket.
    const claimed = await tx.order.updateMany({
      where: { id: orderId, status: "DISPATCHED" },
      data: { status: "RTO" },
    });
    if (claimed.count === 0) {
      const existing = await tx.order.findUnique({
        where: { id: orderId },
        select: { status: true },
      });
      if (!existing) throw new Error("Order not found.");
      throw new Error("Can only mark as RTO from DISPATCHED status.");
    }

    await tx.rtoRecord.create({
      data: {
        orderId,
        warehouseId: data.warehouseId,
        receivedBy: data.receivedBy,
        rtoDocketNumber,
        rtoDate: new Date(),
      },
    });

    // Create a new docket for RTO (old one stays)
    await tx.docket.create({
      data: {
        orderId,
        docketNumber: rtoDocketNumber,
      },
    });
  });

  await syncOrderTrackingStatus(orderId, "RTO");
  await syncOrderDocumentsToInventory(orderId);

  await notifyRoles(["FINANCE", "WAREHOUSE"], {
    type: "ORDER_RTO",
    title: "Order marked RTO",
    body: `RTO docket ${rtoDocketNumber} created. Warehouse inward is pending.`,
    href: "/dashboard/logistics",
    dedupeKey: `order-rto:${orderId}`,
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/finance");
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

export async function addDocket(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "logistics", "canCreate");

  const orderId = formData.get("orderId") as string;
  const docketNumber = formData.get("docketNumber") as string;
  const courierName = (formData.get("courierName") as string) || null;
  const ewayBillNumber = (formData.get("ewayBillNumber") as string)?.trim() || "";
  const podDocumentUrl = formData.get("podDocumentUrl") as string;

  if (!orderId || !docketNumber) {
    throw new Error("Order and docket number are required.");
  }

  const duplicateNumber = await prisma.docket.findFirst({
    where: { docketNumber },
    select: { id: true },
  });
  if (duplicateNumber) throw new Error("Docket number already exists.");

  if (ewayBillNumber) {
    const formatError = validateEwayBillNumber(ewayBillNumber);
    if (formatError) throw new Error(formatError);
    const existing = await prisma.docket.findFirst({
      where: { ewayBillNumber },
    });
    if (existing) {
      throw new Error("E-Way Bill number already exists.");
    }
  }

  await prisma.$transaction(async tx => {
    await tx.docket.create({
      data: {
        orderId,
        docketNumber,
        courierName,
        ewayBillNumber: ewayBillNumber || null,
        podDocumentUrl: podDocumentUrl || null,
      },
    });
    await syncOrderDocumentsToInventory(orderId, tx);
  });

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { clientName: true, deliveryLocation: true },
  });
  await notifyRoles(["FINANCE"], {
    type: "DOCKET_ASSIGNED",
    title: "Docket assigned — E-Way Bill needed",
    body: `${docketNumber} added for ${order?.clientName ?? "an order"}${
      order?.deliveryLocation ? ` (${order.deliveryLocation})` : ""
    }.`,
    href: "/dashboard/finance",
    dedupeKey: `docket-assigned:${orderId}:${docketNumber}`,
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

export async function updateDocket(id: string, formData: FormData) {
  const user = await getSession();
  requirePermission(user, "logistics", "canEdit");

  const docketNumber = formData.get("docketNumber") as string;
  const courierName = (formData.get("courierName") as string) || null;
  const ewayBillNumber = (formData.get("ewayBillNumber") as string)?.trim() || "";
  const podDocumentUrl = formData.get("podDocumentUrl") as string;

  if (!docketNumber) throw new Error("Docket number is required.");

  const docket = await prisma.docket.findUnique({
    where: { id },
    select: { id: true, orderId: true, order: { select: { status: true } } },
  });
  if (!docket) throw new Error("Docket not found.");

  // The docket number is unique across all orders, so a duplicate has to be
  // rejected explicitly or the raw constraint error leaks.
  const duplicateNumber = await prisma.docket.findFirst({
    where: { docketNumber, id: { not: id } },
    select: { id: true },
  });
  if (duplicateNumber) throw new Error("Docket number already exists.");

  if (ewayBillNumber) {
    const formatError = validateEwayBillNumber(ewayBillNumber);
    if (formatError) throw new Error(formatError);
    const duplicate = await prisma.docket.findFirst({
      where: { ewayBillNumber, id: { not: id } },
    });
    if (duplicate) throw new Error("E-Way Bill number already exists.");
  }

  // A docket stops being editable once the order has left the warehouse, so an
  // operator cannot rewrite the docket tied to a parcel that is already in
  // transit.
  if (!DOCKET_EDITABLE_STATUSES.includes(docket.order.status)) {
    throw new Error(
      `A docket can only be edited while the order is in the warehouse; this order is "${docket.order.status}".`
    );
  }

  await prisma.$transaction(async tx => {
    await tx.docket.update({
      where: { id },
      data: {
        docketNumber,
        courierName,
        ewayBillNumber: ewayBillNumber || null,
        podDocumentUrl: podDocumentUrl || null,
      },
    });
    if (docket.orderId) await syncOrderDocumentsToInventory(docket.orderId, tx);
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard");
}

export async function updateDocketPod(docketId: string, podDocumentUrl: string) {
  const user = await getSession();
  requirePermission(user, "logistics", "canEdit");

  const updated = await prisma.docket.update({
    where: { id: docketId },
    data: { podDocumentUrl: podDocumentUrl || null },
    select: { orderId: true },
  });
  if (updated.orderId) await syncOrderDocumentsToInventory(updated.orderId);

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard");
}

export async function deleteDocket(id: string) {
  const user = await getSession();
  requirePermission(user, "logistics", "canDelete");

  const docket = await prisma.docket.findUnique({
    where: { id },
    select: { ewayBillNumber: true, podDocumentUrl: true, ewayBillDocumentUrl: true },
  });
  if (!docket) throw new Error("Docket not found.");

  // A docket carrying an e-way bill or POD is a compliance record. Deleting it
  // would destroy the only copy of those references.
  if (docket.ewayBillNumber || docket.podDocumentUrl || docket.ewayBillDocumentUrl) {
    throw new Error(
      "This docket carries an e-way bill or POD and cannot be deleted. Remove it from the order only after the records are archived."
    );
  }

  await prisma.docket.delete({ where: { id } });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard");
}

export async function advanceOrderStatus(orderId: string, status: string): Promise<ActionResult> {
  try {
    const user = await getSession();
    requirePermission(user, "logistics", "canEdit");

    if (!isValidOrderStatus(status)) {
      return actionFailure(`Unknown order status "${status}".`);
    }

    await prisma.$transaction(async (tx) => {
      // Re-read inside the transaction and guard the update on the current status
      // so two concurrent advances cannot both succeed (last-write-wins).
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          status: true,
          deliveryChallans: { select: { id: true }, take: 1 },
          dockets: {
            select: { docketNumber: true, ewayBillNumber: true },
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          },
          rtoRecords: { select: { id: true }, take: 1 },
        },
      });
      if (!order) failWith("Order not found.");

      const transitionError = orderTransitionError(order.status, status);
      if (transitionError) failWith(transitionError);

      // Enforce stage ownership: Finance-generated, RTO, delivery-confirmation,
      // invoicing, warranty and cancellation transitions have dedicated actions
      // with their own permissions and side effects.
      if (!isLogisticsOwnedOrderTransition(order.status, status)) {
        failWith("Only logistics-owned status transitions are allowed here.");
      }

      // Require the artifacts created by the upstream owning workflows before
      // advancing into the next logistics stage.
      const docketWithNumber = order.dockets.find(d => Boolean(d.docketNumber?.trim()));
      const hasEwayBill = order.dockets.some(d => Boolean(d.ewayBillNumber?.trim()));
      if (status === "DOCKET_REQUESTED" && order.deliveryChallans.length === 0) {
        failWith("A delivery challan must be generated before requesting a docket.");
      }
      if (
        (status === "DOCKET_ASSIGNED" ||
          status === "EWAY_BILL_REQUESTED" ||
          status === "RTO_EWAY_BILL_REQUESTED") &&
        !docketWithNumber
      ) {
        failWith("Add a docket before advancing this stage.");
      }
      if ((status === "PACKED_AND_LABELLED" || status === "RTO_IN_TRANSIT") && !hasEwayBill) {
        failWith("An E-Way Bill must be generated before advancing this stage.");
      }
      if (status === "RTO_DC_REQUESTED" && order.rtoRecords.length === 0) {
        failWith("An RTO record is required before requesting an RTO DC.");
      }

      // A consignment above ₹50,000 must carry an e-way bill before it can be
      // dispatched.
      if (status === "DISPATCHED") {
        const dc = await tx.deliveryChallan.findFirst({
          where: { orderId },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          select: { taxableValue: true, totalTaxAmount: true },
        });
        const docket = await tx.docket.findFirst({
          where: { orderId },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          select: { ewayBillNumber: true },
        });
        const consignmentValue =
          (dc?.taxableValue ? Number(dc.taxableValue) : 0) +
          (dc?.totalTaxAmount ? Number(dc.totalTaxAmount) : 0);
        if (consignmentValue > 50000 && !docket?.ewayBillNumber) {
          failWith("E-Way Bill is required for consignments above ₹50,000 before dispatch.");
        }
      }

      const updated = await tx.order.updateMany({
        where: { id: orderId, status: order.status },
        data: { status },
      });
      if (updated.count === 0) {
        failWith("Order status changed by another user. Please refresh and try again.");
      }
    });

    await syncOrderTrackingStatus(orderId, status);

    if (status === "EWAY_BILL_REQUESTED" || status === "RTO_EWAY_BILL_REQUESTED") {
      await notifyRoles(["FINANCE"], {
        type: "EWAY_BILL_REQUESTED",
        title:
          status === "RTO_EWAY_BILL_REQUESTED"
            ? "RTO E-Way Bill requested"
            : "E-Way Bill requested",
        body: "Logistics is waiting on Finance to generate the E-Way Bill.",
        href: "/dashboard/finance",
        dedupeKey: `eway-requested:${orderId}:${status}`,
      });
    } else if (status === "DISPATCHED") {
      await notifyRoles(["FINANCE"], {
        type: "ORDER_DISPATCHED",
        title: "Order dispatched",
        body: "A dispatched order is ready for invoicing.",
        href: "/dashboard/finance",
        dedupeKey: `order-dispatched:${orderId}`,
      });
    }

    revalidatePath("/dashboard/logistics");
    revalidatePath("/dashboard");
    return actionSuccess();
  } catch (error) {
    if (error instanceof ActionFailure) return actionFailure(error.message);
    const message = error instanceof Error ? error.message : "";
    if (message === "Unauthorized" || message === "Permission denied") {
      return actionFailure(message);
    }
    console.error("[advanceOrderStatus] failed", { orderId, status, error });
    return actionFailure("Could not advance order status. Check the server log for details.");
  }
}

// ─── Delivery Partner / Courier dropdown (category "courierName") ───

export async function getLogisticsCourierOptions() {
  const user = await getSession();
  requirePermission(user, "logistics", "canView");

  const options = await prisma.dropdownOption.findMany({
    where: { category: "courierName" },
    orderBy: { value: "asc" },
  });

  return {
    courierName: options.map(o => o.value),
    allOptions: options.map(o => ({ id: o.id, category: o.category, value: o.value })),
  };
}

export async function addLogisticsCourierOption(value: string) {
  const user = await getSession();
  requirePermission(user, "logistics", "canCreate");

  await prisma.dropdownOption.upsert({
    where: { category_value: { category: "courierName", value } },
    update: {},
    create: { category: "courierName", value },
  });

  revalidatePath("/dashboard/logistics");
}

export async function deleteLogisticsCourierOption(id: string) {
  const user = await getSession();
  requirePermission(user, "logistics", "canDelete");

  await prisma.dropdownOption.delete({ where: { id } });

  revalidatePath("/dashboard/logistics");
}

// ─── Backfill: bulk-imported inventory → Logistics orders ───
//
// Bulk Excel uploads only create InventoryItem rows, so delivered assets from
// those sheets are invisible to the stage modules. This action materialises the
// missing Order/Asset/Docket records. It is idempotent: items already linked to
// an order are skipped, so the button can be pressed again after a new upload.

const INVENTORY_SYNC_ALLOWED_EMAILS = new Set([
  "nitay@ditserv.com",
  "manvi.chauhan@ditserv.com",
]);

function requireInventorySyncAccess(user: Awaited<ReturnType<typeof getSession>>) {
  requirePermission(user, "logistics", "canEdit");
  const email = user?.email?.toLowerCase();
  if (!email || !INVENTORY_SYNC_ALLOWED_EMAILS.has(email)) {
    throw new Error("You do not have permission to sync inventory.");
  }
}

export async function previewDeliveredInventorySync() {
  const user = await getSession();
  requireInventorySyncAccess(user);

  return materializeDeliveredInventoryOrders({ dryRun: true, maxGroups: 25 });
}

export async function syncDeliveredInventoryToLogistics() {
  const user = await getSession();
  requireInventorySyncAccess(user);

  const result = await materializeDeliveredInventoryOrders();

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/finance");
  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");

  return result;
}
