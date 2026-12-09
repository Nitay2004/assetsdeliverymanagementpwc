"use server";

import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { getSession, requireAuth } from "@/lib/auth";
import { requireAnyModuleView, requirePermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { syncOrderTrackingStatus } from "@/lib/order-sync";
import { hasPriorDelivery } from "@/app/actions/assignment";
import { calculateZone, calculateTier, calculateTatDays, calculateExpectedDeliveryDate, normalizeOdaLocation } from "@/lib/location-utils";
import { calculateSlaStatus } from "@/lib/sla-utils";
import { DEPLOYED_STATUSES, deployedStatus, isDeployedStatus } from "@/lib/inventory-status";
import { canEditEntity } from "@/lib/entity-lock";
import { formatTime24 } from "@/lib/time-format";
import { ASSET_STATUS, TERMINAL_ORDER_STATUSES } from "@/lib/asset-status";
import { STATUS_LABELS } from "@/lib/reverse-pickup-config";
import {
  isCurrentlyDeliveredToUser,
  reversePickupRequiredMessage,
  type InventoryDeliveryState,
} from "@/lib/inventory-delivery";

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

// Latest Asset row = the item's current assignment. Historical orders remain
// linked to the inventory item, so reading only the newest order is what tells
// us whether the current assignment is delivered or still in transit.
async function getLatestOrderStatuses(
  db: Prisma.TransactionClient,
  inventoryItemIds: string[],
): Promise<Map<string, string>> {
  if (inventoryItemIds.length === 0) return new Map();

  const assets = await db.asset.findMany({
    where: { inventoryItemId: { in: inventoryItemIds } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      inventoryItemId: true,
      order: { select: { status: true } },
    },
  });

  const latest = new Map<string, string>();
  for (const asset of assets) {
    if (!asset.inventoryItemId || latest.has(asset.inventoryItemId)) continue;
    latest.set(asset.inventoryItemId, asset.order.status);
  }
  return latest;
}

function assertCanReturnWithoutReversePickup(
  item: InventoryDeliveryState & { serialNumber: string; employeeName?: string | null },
): void {
  if (!isCurrentlyDeliveredToUser(item)) return;
  throw new Error(reversePickupRequiredMessage(item.serialNumber, item.employeeName));
}

function parseIntValue(value: string | null): number | null {
  if (!value) return null;
  const n = parseInt(value, 10);
  return isNaN(n) ? null : n;
}

/**
 * Derives Expected Delivery Date and SLA Missed/Met from the two dates.
 * Actual Delivery Date is system-managed — it is stamped by the delivery flow
 * (order marked DELIVERED / POD upload / Pafex sync) and is never typable, so it
 * is passed in rather than read from the form.
 */
function resolveSla(formData: FormData, existingActual?: Date | null, existingExpected?: Date | null) {
  const slaStartDate = parseDate(formData.get("slaStartDate") as string);
  const deliveryTatDays = parseIntValue(formData.get("deliveryTatDays") as string);
  const expectedDeliveryDate =
    parseDate(formData.get("expectedDeliveryDate") as string) ??
    parseDate(calculateExpectedDeliveryDate(slaStartDate, deliveryTatDays)) ??
    existingExpected ??
    null;
  return {
    expectedDeliveryDate,
    slaStatus: calculateSlaStatus(existingActual ?? null, expectedDeliveryDate),
  };
}

export async function addInventoryItem(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "inventory", "canCreate");

  const serialNumber = formData.get("serialNumber") as string;
  const model = formData.get("model") as string;

  if (!serialNumber || !model) {
    throw new Error("Serial number and model are required.");
  }

  const rawTrackingStatus = formData.get("trackingStatus") as string;
  const trackingValue = rawTrackingStatus?.toLowerCase() || "";
  const isDelivered = trackingValue.includes("delivered") || trackingValue.includes("confirmed") || trackingValue.includes("dispatched") || trackingValue.includes("invoiced") || trackingValue.includes("payment") || trackingValue.includes("warranty");
  const hasEmployee = !!(formData.get("employeeName") as string);
  const effectiveStatus = isDelivered || hasEmployee ? "SHIPPED_TO_USER" : "PROVISION_PENDING";
  const slaFallback: Date | null = null;

  try {
    await prisma.inventoryItem.create({
      data: {
        serialNumber,
        model,
        partNo: (formData.get("partNo") as string) || null,
        status: effectiveStatus,
        specs: (formData.get("specs") as string) || null,
        partner: (formData.get("partner") as string) || null,
        sr: parseIntValue(formData.get("sr") as string),
        entity: (formData.get("entity") as string) || null,
        userBaseLocation: (formData.get("userBaseLocation") as string) || null,
        imageType: (formData.get("imageType") as string) || null,
        purpose: (formData.get("purpose") as string) || null,
        requestDate: parseDate(formData.get("requestDate") as string),
        count: parseIntValue(formData.get("count") as string),
        employeeName: (formData.get("employeeName") as string) || null,
        emailId: (formData.get("emailId") as string) || null,
        shippingAddress: (formData.get("shippingAddress") as string) || null,
        landMark: (formData.get("landMark") as string) || null,
        city: (formData.get("city") as string) || null,
        state: (formData.get("state") as string) || null,
        pinCode: (formData.get("pinCode") as string) || null,
        mobileNumber: (formData.get("mobileNumber") as string) || null,
        pwcRemarks: (formData.get("pwcRemarks") as string) || null,
        laptopMake: (formData.get("laptopMake") as string) || null,
        laptopModel: (formData.get("laptopModel") as string) || null,
        invoiceProductDescription: (formData.get("invoiceProductDescription") as string) || null,
        description: (formData.get("description") as string) || null,
        emailReceivedHour: formatTime24(formData.get("emailReceivedHour") as string) || null,
        cutOffStatus: (formData.get("cutOffStatus") as string) || null,
        slaStartDate: parseDate(formData.get("slaStartDate") as string),
        slaState: (formData.get("slaState") as string) || null,
        zone: (formData.get("zone") as string) || null,
        tier: (formData.get("tier") as string) || null,
        odaLocation: normalizeOdaLocation(formData.get("odaLocation") as string),
        tat: (formData.get("tat") as string) || null,
        deliveryTatDays: parseIntValue(formData.get("deliveryTatDays") as string),
        expectedDeliveryDate: resolveSla(formData, null, slaFallback).expectedDeliveryDate,
        actualDeliveryDate: null,
        slaStatus: resolveSla(formData, null, slaFallback).slaStatus,
        laptopAcceptanceDate: parseDate(formData.get("laptopAcceptanceDate") as string),
        invoicedQuantity: parseIntValue(formData.get("invoicedQuantity") as string),
        warrantyPeriod: (formData.get("warrantyPeriod") as string) || null,
        warrantyEndPeriod: parseDate(formData.get("warrantyEndPeriod") as string),
        customerInstructionDoc: (formData.get("customerInstructionDoc") as string) || null,
        adaptorAdded: (formData.get("adaptorAdded") as string) || null,
        accessoryHeadsetMouse: (formData.get("accessoryHeadsetMouse") as string) || null,
        stickerColour: (formData.get("stickerColour") as string) || null,
        deliveryDate: parseDate(formData.get("deliveryDate") as string),
        dc: (formData.get("dc") as string) || null,
        vendor: (formData.get("vendor") as string) || null,
        deliveredLocation: (formData.get("deliveredLocation") as string) || null,
        docketNumber: (formData.get("docketNumber") as string) || null,
        trackingStatus: rawTrackingStatus || null,
        trackingSubStatus: (formData.get("trackingSubStatus") as string) || null,
        pickupDate: parseDate(formData.get("pickupDate") as string),
        alternatePhoneNumber: (formData.get("alternatePhoneNumber") as string) || null,
        processStatus: (formData.get("processStatus") as string) || null,
        machineWs1Status: (formData.get("machineWs1Status") as string) || null,
        serialNoInWs1: (formData.get("serialNoInWs1") as string) || null,
        dateOfWs1Update: parseDate(formData.get("dateOfWs1Update") as string),
        servicesStartDate: parseDate(formData.get("servicesStartDate") as string),
        invoicingWarehouse: (formData.get("invoicingWarehouse") as string) || null,
        boxSerialNo: (formData.get("boxSerialNo") as string) || null,
        checkField: (formData.get("checkField") as string) || null,
        remark: (formData.get("remark") as string) || null,
        dcNumber: (formData.get("dcNumber") as string) || null,
        date: parseDate(formData.get("date") as string),
        csvStatus: (formData.get("csvStatus") as string) || null,
        inwardDate1: parseDate(formData.get("inwardDate") as string),
        outwardDate1: parseDate(formData.get("outwardDate") as string),
      },
    });
  } catch (e) {
    if ((e as any)?.code === "P2002") {
      throw new Error("Serial number already exists.");
    }
    throw new Error("Failed to add item.");
  }

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

export async function updateInventoryItem(id: string, formData: FormData) {
  const user = await getSession();
  requirePermission(user, "inventory", "canEdit");

  const serialNumber = formData.get("serialNumber") as string;
  const model = formData.get("model") as string;

  if (!serialNumber || !model) {
    throw new Error("Serial number and model are required.");
  }

  const rawTrackingStatus = formData.get("trackingStatus") as string;
  const trackingValue = rawTrackingStatus?.toLowerCase() || "";
  const isDelivered = trackingValue.includes("delivered") || trackingValue.includes("confirmed") || trackingValue.includes("dispatched") || trackingValue.includes("invoiced") || trackingValue.includes("payment") || trackingValue.includes("warranty");

  const current = await prisma.inventoryItem.findUnique({ where: { id } });
  // An entity, once saved, is part of the customer's record. Non-admins keep the
  // stored value even when the form posts a different one (the field is disabled
  // in the UI, so a disabled input submits nothing at all).
  const entityEditable = canEditEntity(user?.role, current?.entity);
  const newEmployeeName = (formData.get("employeeName") as string)?.trim() || null;
  const clearingUser = !!current?.employeeName && !newEmployeeName;

  // Removing the user from a deployed, delivered asset is a warehouse return.
  // It must go through Reverse Pickup so the pickup and warehouse receipt are
  // recorded instead of being silently skipped by an edit.
  if (current && clearingUser) {
    const latestOrderStatus = (await getLatestOrderStatuses(prisma, [id])).get(id) ?? null;
    assertCanReturnWithoutReversePickup({ ...current, latestOrderStatus });
  }

  let effectiveStatus = current?.status;
  if (clearingUser && isDeployedStatus(effectiveStatus)) {
    // No user left on the item — it is back in stock, not allocated.
    effectiveStatus = "ASSET_RETURN_TO_WAREHOUSE";
  } else if (isDelivered && effectiveStatus === "ASSET_RETURN_TO_WAREHOUSE") {
    effectiveStatus = deployedStatus(current?.status);
  }
  const slaFallback = current?.expectedDeliveryDate ?? null;
  // Actual Delivery Date is stamped by the delivery flow, never typed in the form.
  const sla = resolveSla(formData, current?.actualDeliveryDate, slaFallback);

  // Editing the user must not silently erase the previous assignment: snapshot
  // it into history first (same pattern as returnItemToStock / reassignItem).
  if (current?.employeeName && current.employeeName !== newEmployeeName) {
    const alreadyRecorded = await prisma.assignmentRecord.findFirst({
      where: { inventoryItemId: id, employeeName: current.employeeName },
    });
    if (!alreadyRecorded) {
      await prisma.assignmentRecord.create({
        data: {
          inventoryItemId: id,
          employeeName: current.employeeName,
          emailId: current.emailId,
          mobileNumber: current.mobileNumber,
          alternatePhoneNumber: current.alternatePhoneNumber,
          shippingAddress: current.shippingAddress,
          landMark: current.landMark,
          city: current.city,
          state: current.state,
          pinCode: current.pinCode,
          purpose: current.purpose,
          requestDate: current.requestDate,
          userBaseLocation: current.userBaseLocation,
          imageType: current.imageType,
          count: current.count,
          pwcRemarks: current.pwcRemarks,
          trackingStatus: current.trackingStatus,
          trackingSubStatus: current.trackingSubStatus,
          dcNumber: current.dcNumber,
          docketNumber: current.docketNumber,
          deliveryDate: current.deliveryDate,
          assignedAt: new Date(),
        },
      });
    }
  }

  try {
    await prisma.inventoryItem.update({
      where: { id },
      data: {
        serialNumber,
        model,
        partNo: (formData.get("partNo") as string) || null,
        specs: (formData.get("specs") as string) || null,
        partner: (formData.get("partner") as string) || null,
        sr: parseIntValue(formData.get("sr") as string),
        entity: entityEditable
          ? (formData.get("entity") as string) || null
          : current?.entity ?? null,
        userBaseLocation: (formData.get("userBaseLocation") as string) || null,
        imageType: (formData.get("imageType") as string) || null,
        purpose: (formData.get("purpose") as string) || null,
        requestDate: parseDate(formData.get("requestDate") as string),
        count: parseIntValue(formData.get("count") as string),
        employeeName: newEmployeeName,
        emailId: (formData.get("emailId") as string) || null,
        shippingAddress: (formData.get("shippingAddress") as string) || null,
        landMark: (formData.get("landMark") as string) || null,
        city: (formData.get("city") as string) || null,
        state: (formData.get("state") as string) || null,
        pinCode: (formData.get("pinCode") as string) || null,
        mobileNumber: (formData.get("mobileNumber") as string) || null,
        pwcRemarks: (formData.get("pwcRemarks") as string) || null,
        laptopMake: (formData.get("laptopMake") as string) || null,
        laptopModel: (formData.get("laptopModel") as string) || null,
        invoiceProductDescription: (formData.get("invoiceProductDescription") as string) || null,
        description: (formData.get("description") as string) || null,
        emailReceivedHour: formatTime24(formData.get("emailReceivedHour") as string) || null,
        cutOffStatus: (formData.get("cutOffStatus") as string) || null,
        slaStartDate: parseDate(formData.get("slaStartDate") as string),
        slaState: (formData.get("slaState") as string) || null,
        zone: (formData.get("zone") as string) || null,
        tier: (formData.get("tier") as string) || null,
        odaLocation: normalizeOdaLocation(formData.get("odaLocation") as string),
        tat: (formData.get("tat") as string) || null,
        deliveryTatDays: parseIntValue(formData.get("deliveryTatDays") as string),
        expectedDeliveryDate: sla.expectedDeliveryDate,
        actualDeliveryDate: current?.actualDeliveryDate ?? null,
        slaStatus: sla.slaStatus,
        laptopAcceptanceDate: parseDate(formData.get("laptopAcceptanceDate") as string),
        invoicedQuantity: parseIntValue(formData.get("invoicedQuantity") as string),
        warrantyPeriod: (formData.get("warrantyPeriod") as string) || null,
        warrantyEndPeriod: parseDate(formData.get("warrantyEndPeriod") as string),
        customerInstructionDoc: (formData.get("customerInstructionDoc") as string) || null,
        adaptorAdded: (formData.get("adaptorAdded") as string) || null,
        accessoryHeadsetMouse: (formData.get("accessoryHeadsetMouse") as string) || null,
        stickerColour: (formData.get("stickerColour") as string) || null,
        deliveryDate: parseDate(formData.get("deliveryDate") as string),
        dc: (formData.get("dc") as string) || null,
        vendor: (formData.get("vendor") as string) || null,
        deliveredLocation: (formData.get("deliveredLocation") as string) || null,
        docketNumber: (formData.get("docketNumber") as string) || null,
        status: effectiveStatus,
        trackingStatus: rawTrackingStatus || null,
        trackingSubStatus: (formData.get("trackingSubStatus") as string) || null,
        pickupDate: parseDate(formData.get("pickupDate") as string),
        alternatePhoneNumber: (formData.get("alternatePhoneNumber") as string) || null,
        processStatus: (formData.get("processStatus") as string) || null,
        machineWs1Status: (formData.get("machineWs1Status") as string) || null,
        serialNoInWs1: (formData.get("serialNoInWs1") as string) || null,
        dateOfWs1Update: parseDate(formData.get("dateOfWs1Update") as string),
        servicesStartDate: parseDate(formData.get("servicesStartDate") as string),
        invoicingWarehouse: (formData.get("invoicingWarehouse") as string) || null,
        boxSerialNo: (formData.get("boxSerialNo") as string) || null,
        checkField: (formData.get("checkField") as string) || null,
        remark: (formData.get("remark") as string) || null,
        dcNumber: (formData.get("dcNumber") as string) || null,
        date: parseDate(formData.get("date") as string),
        csvStatus: (formData.get("csvStatus") as string) || null,
        inwardDate1: parseDate(formData.get("inwardDate") as string),
        outwardDate1: parseDate(formData.get("outwardDate") as string),
      },
    });
  } catch (e: any) {
    if (e?.code === "P2002") {
      throw new Error("Serial number already exists.");
    }
    throw new Error("Failed to update item.");
  }

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
  redirect("/dashboard/inventory");
}

export async function deleteInventoryItem(id: string) {
  const user = await getSession();
  requirePermission(user, "inventory", "canDelete");

  // AssignmentRecord is onDelete: Cascade, so deleting the item would erase the
  // whole custody history of the asset. Refuse rather than lose compliance
  // data; the item can be retired instead.
  const [assignmentCount, assetCount, rpCount] = await Promise.all([
    prisma.assignmentRecord.count({ where: { inventoryItemId: id } }),
    prisma.asset.count({ where: { inventoryItemId: id } }),
    prisma.reversePickupRequest.count({ where: { inventoryItemId: id } }),
  ]);
  if (assignmentCount > 0 || assetCount > 0 || rpCount > 0) {
    throw new Error(
      "This asset has assignment, order or reverse-pickup history and cannot be deleted. Retire it instead."
    );
  }

  try {
    await prisma.inventoryItem.delete({ where: { id } });
  } catch {
    throw new Error("Failed to delete item.");
  }

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

export async function returnItemToStock(id: string) {
  const user = await getSession();
  requirePermission(user, "inventory", "canEdit");

  const existing = await prisma.inventoryItem.findUnique({ where: { id } });
  if (!existing) throw new Error("Item not found.");

  const latestOrderStatus = (await getLatestOrderStatuses(prisma, [id])).get(id) ?? null;
  assertCanReturnWithoutReversePickup({ ...existing, latestOrderStatus });

  // Save current assignment to history before clearing (skip if already recorded)
  if (existing.employeeName) {
    const alreadyRecorded = await prisma.assignmentRecord.findFirst({
      where: { inventoryItemId: id, employeeName: existing.employeeName },
    });
    if (!alreadyRecorded) {
      await prisma.assignmentRecord.create({
        data: {
          inventoryItemId: id,
          employeeName: existing.employeeName,
          emailId: existing.emailId,
          mobileNumber: existing.mobileNumber,
          alternatePhoneNumber: existing.alternatePhoneNumber,
          shippingAddress: existing.shippingAddress,
          landMark: existing.landMark,
          city: existing.city,
          state: existing.state,
          pinCode: existing.pinCode,
          purpose: existing.purpose,
          requestDate: existing.requestDate,
          userBaseLocation: existing.userBaseLocation,
          imageType: existing.imageType,
          count: existing.count,
          pwcRemarks: existing.pwcRemarks,
          trackingStatus: existing.trackingStatus,
          trackingSubStatus: existing.trackingSubStatus,
          dcNumber: existing.dcNumber,
          docketNumber: existing.docketNumber,
          deliveryDate: existing.deliveryDate,
          assignedAt: new Date(),
        },
      });
    }
  }

  await prisma.inventoryItem.update({
    where: { id },
    data: {
      status: "ASSET_RETURN_TO_WAREHOUSE",
      trackingStatus: null,
      trackingSubStatus: null,
      employeeName: null,
      emailId: null,
      mobileNumber: null,
      alternatePhoneNumber: null,
      shippingAddress: null,
      landMark: null,
      city: null,
      state: null,
      pinCode: null,
      purpose: null,
      requestDate: null,
      userBaseLocation: null,
      imageType: null,
      count: null,
      pwcRemarks: null,
      dcNumber: null,
      docketNumber: null,
      deliveryDate: null,
    },
  });

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

export async function cancelItemAssignment(id: string) {
  const user = await getSession();
  requirePermission(user, "inventory", "canEdit");

  const existing = await prisma.inventoryItem.findUnique({ where: { id } });
  if (!existing) throw new Error("Item not found.");
  if (!isDeployedStatus(existing.status)) throw new Error("Only allocated items can be cancelled.");

  const latestOrderStatus = (await getLatestOrderStatuses(prisma, [id])).get(id) ?? null;
  assertCanReturnWithoutReversePickup({ ...existing, latestOrderStatus });

  await prisma.$transaction(async (tx) => {
    if (existing.employeeName) {
      await tx.assignmentRecord.create({
        data: {
          inventoryItemId: id,
          employeeName: existing.employeeName,
          emailId: existing.emailId,
          mobileNumber: existing.mobileNumber,
          alternatePhoneNumber: existing.alternatePhoneNumber,
          shippingAddress: existing.shippingAddress,
          landMark: existing.landMark,
          city: existing.city,
          state: existing.state,
          pinCode: existing.pinCode,
          purpose: existing.purpose,
          requestDate: existing.requestDate,
          userBaseLocation: existing.userBaseLocation,
          imageType: existing.imageType,
          count: existing.count,
          pwcRemarks: existing.pwcRemarks,
          trackingStatus: "Shipment Cancelled",
          dcNumber: existing.dcNumber,
          docketNumber: existing.docketNumber,
          deliveryDate: existing.deliveryDate,
          assignedAt: new Date(),
        },
      });
    }

    await tx.inventoryItem.update({
      where: { id },
      data: {
        status: "ASSET_RETURN_TO_WAREHOUSE",
        trackingStatus: "Shipment Cancelled",
        trackingSubStatus: null,
        employeeName: null,
        emailId: null,
        mobileNumber: null,
        alternatePhoneNumber: null,
        shippingAddress: null,
        landMark: null,
        city: null,
        state: null,
        pinCode: null,
        purpose: null,
        requestDate: null,
        userBaseLocation: null,
        imageType: null,
        count: null,
        pwcRemarks: null,
        dcNumber: null,
        docketNumber: null,
        deliveryDate: null,
      },
    });

    const asset = await tx.asset.findFirst({
      where: {
        inventoryItemId: id,
        order: { status: { notIn: TERMINAL_ORDER_STATUSES } },
      },
      select: { orderId: true },
    });
    if (asset) {
      await tx.order.update({
        where: { id: asset.orderId },
        data: { status: "CANCELLED" },
      });
      await tx.asset.updateMany({
        where: { inventoryItemId: id, orderId: asset.orderId },
        data: { status: "cancelled" },
      });
    }
  });

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard");
}

export async function getDistinctFieldValues() {
  const user = await requireAuth();
  requireAnyModuleView(user, [
    "inventory",
    "warehouse",
    "provisioning",
    "finance",
    "logistics",
    "reverse-pickup",
  ]);
  const options = await prisma.dropdownOption.findMany({
    orderBy: { value: "asc" },
  });

  return {
    entities: options.filter((o) => o.category === "entity").map((o) => o.value),
    purposes: options.filter((o) => o.category === "purpose").map((o) => o.value),
    imageTypes: options.filter((o) => o.category === "imageType").map((o) => o.value),
    adaptorAddeds: options.filter((o) => o.category === "adaptorAdded").map((o) => o.value),
    accessoryHeadsetMouses: options.filter((o) => o.category === "accessoryHeadsetMouse").map((o) => o.value),
    stickerColours: options.filter((o) => o.category === "stickerColour").map((o) => o.value),
    warehouseLocations: options.filter((o) => o.category === "warehouseLocation").map((o) => o.value),
    allOptions: options.map((o) => ({ id: o.id, category: o.category, value: o.value })),
  };
}

export async function checkSerialNumber(serialNumber: string) {
  const user = await requireAuth();
  requireAnyModuleView(user, ["inventory", "warehouse", "provisioning"]);
  if (!serialNumber.trim()) return { exists: false };
  const item = await prisma.inventoryItem.findUnique({
    where: { serialNumber: serialNumber.trim() },
    select: { id: true },
  });
  return { exists: !!item };
}

export async function seedDropdownOptions() {
  const user = await getSession();
  requirePermission(user, "inventory", "canCreate");

  const [existingEntities, existingPurposes, existingImageTypes, existingAdaptors, existingHeadset, existingStickers, existingWarehouseLocs] = await Promise.all([
    prisma.inventoryItem.groupBy({
      by: ["entity"],
      where: { entity: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["purpose"],
      where: { purpose: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["imageType"],
      where: { imageType: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["adaptorAdded"],
      where: { adaptorAdded: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["accessoryHeadsetMouse"],
      where: { accessoryHeadsetMouse: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["stickerColour"],
      where: { stickerColour: { not: null } },
    }),
    prisma.inventoryItem.groupBy({
      by: ["invoicingWarehouse"],
      where: { invoicingWarehouse: { not: null } },
    }),
  ]);

  const defaultWarehouseLocs = ["Kolkata", "Bangalore", "Gurgaon"];

  const toInsert = [
    ...existingEntities.map((e) => ({ category: "entity", value: e.entity! })),
    ...existingPurposes.map((p) => ({ category: "purpose", value: p.purpose! })),
    ...existingImageTypes.map((i) => ({ category: "imageType", value: i.imageType! })),
    ...existingAdaptors.map((a) => ({ category: "adaptorAdded", value: a.adaptorAdded! })),
    ...existingHeadset.map((h) => ({ category: "accessoryHeadsetMouse", value: h.accessoryHeadsetMouse! })),
    ...existingStickers.map((s) => ({ category: "stickerColour", value: s.stickerColour! })),
    ...existingWarehouseLocs.map((w) => ({ category: "warehouseLocation", value: w.invoicingWarehouse! })),
    ...defaultWarehouseLocs.map((v) => ({ category: "warehouseLocation", value: v })),
  ];

  for (const { category, value } of toInsert) {
    await prisma.dropdownOption.upsert({
      where: { category_value: { category, value } },
      update: {},
      create: { category, value },
    });
  }
}

export async function addDropdownOption(category: string, value: string) {
  const user = await getSession();
  requirePermission(user, "inventory", "canCreate");

  await prisma.dropdownOption.upsert({
    where: { category_value: { category, value } },
    update: {},
    create: { category, value },
  });

  revalidatePath("/dashboard/inventory");
}

export async function deleteDropdownOption(id: string) {
  const user = await getSession();
  requirePermission(user, "inventory", "canDelete");

  await prisma.dropdownOption.delete({ where: { id } });

  revalidatePath("/dashboard/inventory");
}

export async function getInventoryItem(id: string) {
  const user = await requireAuth();
  requirePermission(user, "inventory", "canView");
  const item = await prisma.inventoryItem.findUnique({
    where: { id },
    include: {
      assets: {
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 1,
        select: { order: { select: { status: true } } },
      },
    },
  });
  if (!item) return null;
  const { assets, ...rest } = item;
  return { ...rest, latestOrderStatus: assets[0]?.order.status ?? null };
}

export async function reassignItem(id: string, formData: FormData) {
  const user = await getSession();
  requirePermission(user, "inventory", "canEdit");

  const employeeName = (formData.get("employeeName") as string) || null;
  const emailId = (formData.get("emailId") as string) || null;
  const mobileNumber = (formData.get("mobileNumber") as string) || null;
  const alternatePhoneNumber = (formData.get("alternatePhoneNumber") as string) || null;
  const shippingAddress = (formData.get("shippingAddress") as string) || null;
  const landMark = (formData.get("landMark") as string) || null;
  const city = (formData.get("city") as string) || null;
  const state = (formData.get("state") as string) || null;
  const pinCode = (formData.get("pinCode") as string) || null;
  const purpose = (formData.get("purpose") as string) || null;
  const requestDate = parseDate(formData.get("requestDate") as string);
  const userBaseLocation = (formData.get("userBaseLocation") as string) || null;
  const imageType = (formData.get("imageType") as string) || null;
  const count = parseIntValue(formData.get("count") as string);
  const pwcRemarks = (formData.get("pwcRemarks") as string) || null;
  const partner = (formData.get("partner") as string) || null;
  const sr = parseIntValue(formData.get("sr") as string);
  const submittedEntity = (formData.get("entity") as string) || null;

  const emailReceivedHour = formatTime24(formData.get("emailReceivedHour") as string) || null;
  const cutOffStatus = (formData.get("cutOffStatus") as string) || null;
  const slaStartDate = parseDate(formData.get("slaStartDate") as string);
  const slaState = (formData.get("slaState") as string) || null;
  const zone = calculateZone(city, state);
  const tier = calculateTier(city, state);
  const odaLocation = normalizeOdaLocation(formData.get("odaLocation") as string);
  const tatDays = calculateTatDays(city, state, odaLocation);
  const tat = tatDays === null ? null : String(tatDays);
  const deliveryTatDays = tatDays;
  // Falls back to SLA start date + TAT when the operator left it blank, so the
  // promise date can never silently disagree with the tier it was derived from.
  const expectedDeliveryDate =
    parseDate(formData.get("expectedDeliveryDate") as string) ??
    parseDate(calculateExpectedDeliveryDate(slaStartDate, tatDays));
  const laptopAcceptanceDate = parseDate(formData.get("laptopAcceptanceDate") as string);
  const adaptorAdded = (formData.get("adaptorAdded") as string) || null;
  const accessoryHeadsetMouse = (formData.get("accessoryHeadsetMouse") as string) || null;
  const stickerColour = (formData.get("stickerColour") as string) || null;

  // Always save current assignment to history before applying the new one
  const existing = await prisma.inventoryItem.findUnique({ where: { id } });
  if (!existing) throw new Error("Item not found.");

  // Same freeze as updateInventoryItem: an entity that is already saved stays put
  // unless an ADMIN is the one reassigning.
  const entity = canEditEntity(user?.role, existing.entity) ? submittedEntity : existing.entity;

  // Actual Delivery Date is stamped by the delivery flow, never typed in here — keep
  // whatever the item already carries so a reassignment can never wipe or overwrite it.
  const actualDeliveryDate = existing.actualDeliveryDate;
  const slaStatus = calculateSlaStatus(actualDeliveryDate, expectedDeliveryDate);

  // Save the current assignment data as a history record (preserving tracking status),
  // only if that user is not already recorded for this item.
  if (existing?.employeeName) {
    const alreadyRecorded = await prisma.assignmentRecord.findFirst({
      where: { inventoryItemId: id, employeeName: existing.employeeName },
    });
    if (!alreadyRecorded) {
      await prisma.assignmentRecord.create({
        data: {
          inventoryItemId: id,
          employeeName: existing.employeeName,
          emailId: existing.emailId,
          mobileNumber: existing.mobileNumber,
          alternatePhoneNumber: existing.alternatePhoneNumber,
          shippingAddress: existing.shippingAddress,
          landMark: existing.landMark,
          city: existing.city,
          state: existing.state,
          pinCode: existing.pinCode,
          purpose: existing.purpose,
          requestDate: existing.requestDate,
          userBaseLocation: existing.userBaseLocation,
          imageType: existing.imageType,
          count: existing.count,
          pwcRemarks: existing.pwcRemarks,
          trackingStatus: existing.trackingStatus,
          trackingSubStatus: existing.trackingSubStatus,
          dcNumber: existing.dcNumber,
          docketNumber: existing.docketNumber,
          deliveryDate: existing.deliveryDate,
          assignedAt: new Date(),
        },
      });
    }
  }

  // Record the new assignment only when a user is actually assigned
  if (employeeName) {
    const alreadyRecorded = await prisma.assignmentRecord.findFirst({
      where: { inventoryItemId: id, employeeName },
    });
    if (!alreadyRecorded) {
      await prisma.assignmentRecord.create({
        data: {
          inventoryItemId: id,
          employeeName,
          emailId,
          mobileNumber,
          alternatePhoneNumber,
          shippingAddress,
          landMark,
          city,
          state,
          pinCode,
          purpose,
          requestDate,
          userBaseLocation,
          imageType,
          count,
          pwcRemarks,
        },
      });
    }
  }

  // QC (Clean & Purge) is only required for laptops that were delivered to a user
  // and returned. Fresh/RTO laptops go straight into the allocation flow.
  const wasDelivered = await hasPriorDelivery(existing.id, existing.serialNumber);

  const assignmentFields = {
    employeeName,
    emailId,
    mobileNumber,
    alternatePhoneNumber,
    shippingAddress,
    landMark,
    city,
    state,
    pinCode,
    purpose,
    requestDate,
    userBaseLocation,
    imageType,
    count,
    pwcRemarks,
    partner,
    sr,
    entity,
    zone,
    tier,
    tat,
    deliveryTatDays,
    expectedDeliveryDate,
    actualDeliveryDate,
    slaStatus,
  };

  // Block reassign if asset is currently with a user and not returned to warehouse
  const isCurrentlyWithUser = !!existing.employeeName &&
    (existing.status === "SHIPPED_TO_USER" || existing.status === "ASSET_REDEPLOYED");

  if (isCurrentlyWithUser && employeeName && existing.status !== "ASSET_RETURN_TO_WAREHOUSE") {
    throw new Error("Cannot reassign. Asset is currently assigned to a user. Cancel shipment or wait for reverse pickup/RTO to return it to warehouse first.");
  }

  // If asset is in ASSET_RETURN_TO_WAREHOUSE and being assigned to a new user, mark as redeployed
  if (existing.status === "ASSET_RETURN_TO_WAREHOUSE" && employeeName) {
    await prisma.inventoryItem.update({
      where: { id },
      data: {
        status: "ASSET_REDEPLOYED",
        trackingStatus: "Order Placed",
        ...assignmentFields,
      },
    });
    revalidatePath("/dashboard/inventory");
    revalidatePath("/dashboard/warehouse");
    revalidatePath("/dashboard/provisioning");
    revalidatePath("/dashboard");
    return;
  }

  if (wasDelivered) {
    await prisma.inventoryItem.update({
      where: { id },
      data: {
        status: "QC_PENDING",
        qcRequestedAt: new Date(),
        qcCleanResult: null,
        qcCleanRemarks: null,
        qcCleanDate: null,
        qcCleanBy: null,
        qcPurgeResult: null,
        qcPurgeRemarks: null,
        qcPurgeDate: null,
        qcPurgeBy: null,
        qcFinalResult: null,
        qcRemarks: null,
        qcCompletedAt: null,
        ...assignmentFields,
      },
    });
  } else {
    await prisma.inventoryItem.update({
      where: { id },
      data: {
        status: "SHIPPED_TO_USER",
        trackingStatus: "Order Placed",
        ...assignmentFields,
      },
    });
  }

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard");
}

function safeToDateISO(val: Date | null | undefined): string | null {
  if (!val) return null;
  const t = val.getTime();
  return isNaN(t) ? null : val.toISOString();
}

export async function getAssignmentHistory(itemId: string) {
  const user = await requireAuth();
  requirePermission(user, "inventory", "canView");
  const records = await prisma.assignmentRecord.findMany({
    where: { inventoryItemId: itemId },
    orderBy: [{ assignedAt: "desc" }, { id: "desc" }],
  });
  return records.map((r) => ({
    ...r,
    requestDate: safeToDateISO(r.requestDate),
    deliveryDate: safeToDateISO(r.deliveryDate),
    assignedAt: safeToDateISO(r.assignedAt) ?? "",
  }));
}

export async function getReversePickupHistory(itemId: string, serialNumber?: string | null) {
  const user = await requireAuth();
  requirePermission(user, "inventory", "canView");

  const serial = serialNumber?.trim();
  const records = await prisma.reversePickupRequest.findMany({
    where: {
      OR: [
        { inventoryItemId: itemId },
        ...(serial ? [{ serialNumber: serial }] : []),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      requestNumber: true,
      status: true,
      displayStatus: true,
      employeeName: true,
      emailId: true,
      mobileNumber: true,
      alternatePhoneNumber: true,
      serialNumber: true,
      model: true,
      entity: true,
      imageType: true,
      accessories: true,
      reason: true,
      pickupAddress: true,
      landmark: true,
      city: true,
      state: true,
      pinCode: true,
      warehouseLocation: true,
      courierName: true,
      docketNumber: true,
      pickupDate: true,
      receivedDate: true,
      receivedBy: true,
      inspectionDate: true,
      inspectionRemarks: true,
      qcResult: true,
      qcRemarks: true,
      qcDate: true,
      finalDisposition: true,
      podDocumentUrl: true,
      dcNo: true,
      eWayBillNo: true,
      requestDateHp: true,
      expectedPickupDate: true,
      actualDeliveryPodDate: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return records.map((r) => ({
    ...r,
    statusLabel: STATUS_LABELS[r.status] ?? r.status.replace(/_/g, " "),
    requestDateHp: safeToDateISO(r.requestDateHp),
    pickupDate: safeToDateISO(r.pickupDate),
    receivedDate: safeToDateISO(r.receivedDate),
    inspectionDate: safeToDateISO(r.inspectionDate),
    qcDate: safeToDateISO(r.qcDate),
    expectedPickupDate: safeToDateISO(r.expectedPickupDate),
    actualDeliveryPodDate: safeToDateISO(r.actualDeliveryPodDate),
    createdAt: safeToDateISO(r.createdAt) ?? "",
    updatedAt: safeToDateISO(r.updatedAt) ?? "",
  }));
}

export async function sendToWarehouse(inventoryItemIds: string[]) {
  const user = await getSession();
  requirePermission(user, "inventory", "canCreate");

  const uniqueIds = [...new Set(inventoryItemIds)];
  if (uniqueIds.length === 0) {
    throw new Error("No items selected.");
  }

  const orderId = await prisma.$transaction(async (tx) => {
    // Serialise concurrent dispatches of the same physical items. Without this
    // lock two requests can both read "no active order" and create two orders
    // for the same asset.
    await tx.$queryRaw`
      SELECT id FROM inventory_items
      WHERE id IN (${Prisma.join(uniqueIds)})
      FOR UPDATE
    `;

    const items = await tx.inventoryItem.findMany({
      where: {
        id: { in: uniqueIds },
        status: { in: ["ASSET_RETURN_TO_WAREHOUSE", ...DEPLOYED_STATUSES] },
      },
    });

    if (items.length !== uniqueIds.length) {
      throw new Error("One or more selected items are no longer available.");
    }

    const latestOrderStatuses = await getLatestOrderStatuses(tx, items.map((item) => item.id));
    for (const item of items) {
      assertCanReturnWithoutReversePickup({
        ...item,
        latestOrderStatus: latestOrderStatuses.get(item.id) ?? null,
      });
    }

    const alreadyInOrder = await tx.asset.findFirst({
      where: {
        inventoryItemId: { in: items.map(i => i.id) },
        order: { status: { notIn: TERMINAL_ORDER_STATUSES } },
      },
      include: { order: { select: { id: true, status: true } } },
    });

    if (alreadyInOrder) {
      throw new Error(`One or more items are already assigned to an active order (${alreadyInOrder.order.status}).`);
    }

    // Create an Order
    const orderName = items.length === 1
      ? (items[0].employeeName || items[0].entity || "Individual Dispatch")
      : "Bulk Dispatch Batch";

    const orderLocation = items.length === 1
      ? ([items[0].city, items[0].state].filter(Boolean).join(", ") || "N/A")
      : "Multiple Locations";

    const order = await tx.order.create({
      data: {
        clientName: orderName,
        intermediary: "Direct from Inventory",
        totalQuantity: items.length,
        deliveryLocation: orderLocation,
        status: "ORDER_PLACED", // User requested it to start in Pending Allocation
      },
    });

    // Create Asset slots and link to items
    await tx.asset.createMany({
      data: items.map(item => ({
        orderId: order.id,
        status: ASSET_STATUS.ALLOCATED,
        inventoryItemId: item.id,
      })),
    });

    // Mark the items as deployed to a user. A brand-new asset's first dispatch is
    // "Shipped to User"; anything that has been out before is a redeployment.
    for (const item of items) {
      await tx.inventoryItem.update({
        where: { id: item.id },
        data: { status: deployedStatus(item.status) },
      });
    }

    return order.id;
  });

  await syncOrderTrackingStatus(orderId, "ORDER_PLACED");

  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard");
  return { success: true, orderId };
}

export async function fixInventoryStatusConsistency() {
  const user = await getSession();
  requirePermission(user, "inventory", "canEdit");

  const r1 = await prisma.inventoryItem.updateMany({
    where: { status: "ASSET_RETURN_TO_WAREHOUSE", employeeName: { not: null } },
    data: { status: "ASSET_REDEPLOYED" },
  });

  const r2 = await prisma.inventoryItem.updateMany({
    where: {
      status: "ASSET_RETURN_TO_WAREHOUSE",
      OR: [
        { trackingStatus: { contains: "Delivered", mode: "insensitive" } },
        { trackingStatus: { contains: "Dispatched", mode: "insensitive" } },
        { trackingStatus: { contains: "Invoiced", mode: "insensitive" } },
        { trackingStatus: { contains: "Allocated", mode: "insensitive" } },
      ],
    },
    data: { status: "ASSET_REDEPLOYED" },
  });

  const r3 = await prisma.inventoryItem.updateMany({
    where: {
      status: "ASSET_RETURN_TO_WAREHOUSE",
      assets: { some: { status: ASSET_STATUS.ALLOCATED } },
    },
    data: { status: "ASSET_REDEPLOYED" },
  });

  const total = r1.count + r2.count + r3.count;
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
  return { fixed: total };
}
