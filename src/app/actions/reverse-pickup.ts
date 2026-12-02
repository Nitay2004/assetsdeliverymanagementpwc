"use server";

import { Prisma, type InventoryItem } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { requirePermission, canModuleAction } from "@/lib/permissions";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { normalizeOdaLocation } from "@/lib/location-utils";
import { resolveReversePickupSla } from "@/lib/reverse-pickup-sla";
import { nextSequenceNumber } from "@/lib/sequence-number";
import { hasPriorDelivery } from "@/app/actions/assignment";
import { isDeployedStatus } from "@/lib/inventory-status";
import { hasReachedWarehouse } from "@/lib/reverse-pickup-config";
import { validateEwayBillNumber } from "@/lib/eway-bill";
import { actionFailure, actionSuccess, type ActionResult } from "@/lib/action-result";
import { formatTime24 } from "@/lib/time-format";
import { canCancelReversePickupShipment, canEditReversePickupAddress } from "@/lib/reverse-pickup-status";
import { notifyRoles, notifyUser } from "@/lib/notifications";

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function parseIntValue(value: string | null): number | null {
  if (!value) return null;
  const n = parseInt(value, 10);
  return isNaN(n) ? null : n;
}

// Handover steps are driven from the owning module's dashboard: Logistics owns
// the partner / DC / e-way / docket handovers and Warehouse owns the
// receive-at-warehouse step. A plain user of either module has no
// reverse-pickup:canEdit grant, so these actions also accept the owning module's
// edit permission rather than showing a control that would be rejected on submit.
function requireModuleEditOrReversePickup(
  user: { permissions: unknown; role: string } | null,
  module: "logistics" | "warehouse",
): void {
  if (!user) throw new Error("Unauthorized");
  const canOwn = canModuleAction(user.permissions, user.role, module, "canEdit");
  const canReversePickup = canModuleAction(user.permissions, user.role, "reverse-pickup", "canEdit");
  if (!canOwn && !canReversePickup) throw new Error("Permission denied");
}

// QC and HP-case recording moved out of the Warehouse Reverse tab: the warehouse
// assigns a QC engineer and the engineer works the queue from the Provisioning
// module, so their provisioning edit grant must be accepted alongside warehouse.
function requireReverseQcWork(user: { permissions: unknown; role: string } | null): void {
  if (!user) throw new Error("Unauthorized");
  const canWarehouse = canModuleAction(user.permissions, user.role, "warehouse", "canEdit");
  const canProvisioning = canModuleAction(user.permissions, user.role, "provisioning", "canEdit");
  const canReversePickup = canModuleAction(user.permissions, user.role, "reverse-pickup", "canEdit");
  if (!canWarehouse && !canProvisioning && !canReversePickup) throw new Error("Permission denied");
}

const RPU_NUMBER = /^RPU-([0-9]+)$/;

async function nextReversePickupRequestNumber(): Promise<string> {
  // Atomic DB allocation — no read-then-write race between concurrent submits.
  const seq = await nextSequenceNumber({
    table: "reverse_pickup_requests",
    column: "requestNumber",
    valuePattern: RPU_NUMBER,
  });

  return `RPU-${String(seq).padStart(4, "0")}`;
}

/**
 * Server-side status precondition for a reverse-pickup workflow step.
 *
 * The UI only ever shows the button for the expected predecessor state, but a
 * stale tab, a replayed form submit, or a direct call can still reach the action.
 * Re-reading the row and refusing anything outside `allowed` keeps each step on
 * the documented sequence and stops side effects (restock, date stamping) from
 * running out of order.
 */
async function requireReversePickupStatus(
  id: string,
  allowed: readonly string[],
  actionLabel: string
): Promise<void> {
  const request = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!request) throw new Error("Reverse pickup request not found.");
  if (!allowed.includes(request.status)) {
    throw new Error(
      `${actionLabel} is not allowed while the request is "${request.status}" (expected ${allowed.join(" or ")}).`
    );
  }
}

/**
 * Re-derives the SLA/TAT chain for a stored request. Workflow actions call this
 * whenever they change an input the chain depends on, so a request that was
 * created before the location or email hour was known still ends up with a
 * correct SLA. The stored expected date is *not* fed back in as an override — it
 * is always recomputed from the current city/state/ODA, otherwise a later change
 * of any of those would leave it stale.
 *
 * A record with no stored SLA start date (raised before this logic existed, or
 * with an unusable email hour) is anchored on the day the request was created,
 * not on today, so the expected date stays put instead of sliding forward on
 * every recompute.
 */
async function recomputeSlaForRequest(
  id: string,
  overrides: {
    pickupDate?: Date | null;
    emailReceivedHour?: string | null;
    city?: string | null;
    state?: string | null;
    odaLocation?: string | null;
  } = {}
) {
  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: {
      emailReceivedHour: true,
      city: true,
      state: true,
      odaLocation: true,
      slaStartDate: true,
      pickupDate: true,
      createdAt: true,
    },
  });

  if (!existing) return {};

  return resolveReversePickupSla({
    emailReceivedHour: overrides.emailReceivedHour ?? existing.emailReceivedHour,
    city: overrides.city !== undefined ? overrides.city : existing.city,
    state: overrides.state !== undefined ? overrides.state : existing.state,
    odaLocation:
      overrides.odaLocation !== undefined ? overrides.odaLocation : existing.odaLocation,
    pickupDate: overrides.pickupDate !== undefined ? overrides.pickupDate : existing.pickupDate,
    slaStartDate: existing.slaStartDate,
    fallbackStartDate: existing.createdAt,
  });
}

export async function getReversePickupRequests() {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canView");

  const requests = await prisma.reversePickupRequest.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });

  return requests;
}

export async function getReversePickupRequest(id: string) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canView");

  return prisma.reversePickupRequest.findUnique({ where: { id } });
}

// ─── Reverse pickup eligibility ───
//
// A reverse pickup may only be raised for an asset that is actually out with a
// user (deployed) and has delivery evidence, and only while no other request
// for the same serial is still open. This is the single source of truth for
// those rules: the create action and the form's live inline check both go
// through it, so the reason shown to the operator is exactly the reason the
// server would reject the request.

const TERMINAL_REVERSE_PICKUP_STATUSES = ["COMPLETED", "PICKUP_CANCELLED", "DUPLICATE"] as const;

// Returns serial -> reason for every serial that may NOT be picked up. Serials
// that are fine are simply absent from the map.
async function getReversePickupBlockReasons(serials: string[]): Promise<Map<string, string>> {
  const blocked = new Map<string, string>();
  const unique = [...new Set(serials.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) return blocked;

  const [activeRpRows, inventoryRows] = await Promise.all([
    prisma.reversePickupRequest.findMany({
      where: {
        serialNumber: { in: unique },
        status: { notIn: [...TERMINAL_REVERSE_PICKUP_STATUSES] },
      },
      select: { serialNumber: true, requestNumber: true, status: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.inventoryItem.findMany({
      where: { serialNumber: { in: unique } },
      select: { id: true, serialNumber: true, status: true },
    }),
  ]);

  const inventoryBySerial = new Map(inventoryRows.map((i) => [i.serialNumber, i]));
  // Newest first, so the first row seen per serial is the current open request.
  const activeRpBySerial = new Map<string, { requestNumber: string; status: string }>();
  for (const row of activeRpRows) {
    if (!activeRpBySerial.has(row.serialNumber)) activeRpBySerial.set(row.serialNumber, row);
  }

  for (const serial of unique) {
    // Duplicate guard: while any request for this serial is still open, no
    // second one may be raised. The serial can only be requested again after
    // the open request reaches a terminal state (came back / cancelled).
    const activeRp = activeRpBySerial.get(serial);
    if (activeRp) {
      blocked.set(
        serial,
        `A reverse pickup request is already open for this serial (${activeRp.requestNumber}, status: ${activeRp.status}). Complete or cancel it before raising another one.`
      );
      continue;
    }

    const inventoryItem = inventoryBySerial.get(serial);
    if (!inventoryItem) {
      blocked.set(
        serial,
        "Serial number not found in inventory. Reverse pickup can only be raised for an asset that is deployed and delivered to a user."
      );
      continue;
    }

    // Only an asset that is out with a user (Shipped to User / Asset Redeployed)
    // may be picked up. Anything still in inventory — Provision Pending /
    // Asset Return to Warehouse / QC_PENDING / DEFECTIVE / RETIRED — is in our
    // hands or in provisioning, so there is nothing to collect.
    if (!isDeployedStatus(inventoryItem.status)) {
      blocked.set(
        serial,
        `Asset is in inventory (status: ${inventoryItem.status.toLowerCase().replace(/_/g, " ")}), not deployed to a user. Reverse pickup can only be raised for an asset that is deployed and delivered.`
      );
      continue;
    }

    // Allocated alone is not enough: an asset can be allocated to an order that
    // has not shipped yet (or parked in provisioning). Require delivery evidence.
    const delivered = await hasPriorDelivery(inventoryItem.id, serial);
    if (!delivered) {
      blocked.set(
        serial,
        "Asset is allocated but has no record of being delivered to a user. Reverse pickup can only be raised for an asset that has been delivered."
      );
    }
  }

  return blocked;
}

// Live check used by the form: as soon as a serial is typed, the form asks
// whether a request could actually be created for it and shows the reason when
// it could not. Takes the serials currently on the form so the office table can
// be checked in a single round trip.
export async function checkReversePickupEligibility(
  serials: string[]
): Promise<Record<string, { ok: boolean; message: string }>> {
  const user = await getSession();
  if (!user) throw new Error("Unauthorized");
  requirePermission(user, "reverse-pickup", "canView");

  const unique = [...new Set((serials ?? []).map((s) => (s ?? "").trim()).filter(Boolean))];
  if (unique.length === 0) return {};

  const blocked = await getReversePickupBlockReasons(unique);
  return Object.fromEntries(
    unique.map((serial) => [serial, { ok: !blocked.has(serial), message: blocked.get(serial) ?? "" }])
  );
}

export async function createReversePickupRequest(formData: FormData) {
  const user = await getSession();
  if (!user) throw new Error("Unauthorized");
  requirePermission(user, "reverse-pickup", "canCreate");

  const serialNumber = formData.get("serialNumber") as string;
  const model = formData.get("model") as string;
  const employeeName = formData.get("employeeName") as string;
  const pickupAddress = formData.get("pickupAddress") as string;

  if (!serialNumber || !model || !employeeName || !pickupAddress) {
    throw new Error("Serial number, model, employee name, and pickup address are required.");
  }

  const year = formData.get("year") as string;
  const currentYear = year ? parseIntValue(year) : new Date().getFullYear();

  const city = (formData.get("city") as string) || null;
  const state = (formData.get("state") as string) || null;
  const emailReceivedHour = formatTime24(formData.get("emailReceivedHour") as string) || null;
  const odaLocation = normalizeOdaLocation(formData.get("odaLocation") as string);
  const pickupDate = parseDate(formData.get("pickupDate") as string);

  // Every SLA/TAT field is derived on the server so the stored values can never
  // disagree with the location and email hour they came from. The expected date
  // is deliberately not taken from the form: that field is read-only and echoes
  // the same derivation, so re-deriving here is both simpler and authoritative.
  // The raised date is the fallback SLA anchor, so a request with no usable email
  // hour still gets an expected date and a real Met/Missed verdict later.
  const sla = resolveReversePickupSla({
    emailReceivedHour,
    city,
    state,
    odaLocation,
    pickupDate,
    slaStartDate: parseDate(formData.get("slaStartDate") as string),
    fallbackStartDate: new Date(),
  });

  const data = {
    serialNumber,
    model,

    // Request Info
    year: currentYear,
    type: (formData.get("type") as string) || null,
    srNo: (formData.get("srNo") as string) || null,
    requestDateHp: parseDate(formData.get("requestDateHp") as string),
    employeeId: (formData.get("employeeId") as string) || null,
    alternateId: (formData.get("alternateId") as string) || null,
    lastWorkingDay: parseDate(formData.get("lastWorkingDay") as string),

    // User Details
    employeeName,
    emailId: (formData.get("emailId") as string) || null,
    mobileNumber: (formData.get("mobileNumber") as string) || null,
    contact: (formData.get("contact") as string) || null,

    // Asset
    entity: (formData.get("entity") as string) || null,
    imageType: (formData.get("imageType") as string) || null,
    accessories: (formData.get("accessories") as string) || null,
    reason: (formData.get("reason") as string) || null,

    // Location
    pickupAddress,
    landmark: (formData.get("landmark") as string) || null,
    city,
    state,
    pinCode: (formData.get("pinCode") as string) || null,

    // Warehouse / Logistics
    warehouseLocation: (formData.get("warehouseLocation") as string) || null,
    receiverSerialNo: (formData.get("receiverSerialNo") as string) || null,
    receiverSnEntity: (formData.get("receiverSnEntity") as string) || null,
    displayStatus: (formData.get("displayStatus") as string) || null,
    eta: parseDate(formData.get("eta") as string),
    futureDatePickup: parseDate(formData.get("futureDatePickup") as string),
    dependency: (formData.get("dependency") as string) || null,
    remarks: (formData.get("remarks") as string) || null,

    // SLA / TAT
    emailReceivedHour,
    cutOffStatus: sla.cutOffStatus,
    slaStartDate: sla.slaStartDate,
    slaState: (formData.get("slaState") as string) || null,
    zone1: sla.zone1,
    tier1: sla.tier1,
    odaLocation,
    tat: sla.tat,
    deliveryTat: sla.deliveryTat,
    expectedPickupDate: sla.expectedPickupDate,
    actualDeliveryPodDate: parseDate(formData.get("actualDeliveryPodDate") as string),
    sla: sla.sla,
    laptopAcceptanceDate: parseDate(formData.get("laptopAcceptanceDate") as string),

    // Courier / Tracking
    courierName: (formData.get("courierName") as string) || null,
    docketNumber: (formData.get("docketNumber") as string) || null,
    pickupDate,
    dcNo: (formData.get("dcNo") as string) || null,
    srnNo: (formData.get("srnNo") as string) || null,
    eWayBillNo: (formData.get("eWayBillNo") as string) || null,
    etaForUnitReceived: parseDate(formData.get("etaForUnitReceived") as string),
    caseAge: (formData.get("caseAge") as string) || null,

    // Blancco
    blanccoYesNo: (formData.get("blanccoYesNo") as string) || null,
    blanccoDate: parseDate(formData.get("blanccoDate") as string),

    // Case Info
    caseId: (formData.get("caseId") as string) || null,
    issueReported: (formData.get("issueReported") as string) || null,
    replacementPart: (formData.get("replacementPart") as string) || null,
    exceptionRemarks: (formData.get("exceptionRemarks") as string) || null,
    remark: (formData.get("remark") as string) || null,

    createdBy: user.name || user.email || null,
  };

  const serial = data.serialNumber?.trim();
  if (!serial) {
    throw new Error("Serial number is required");
  }

  // The office flow submits several serials in one field, joined by ", " — every
  // serial must pass the same guards before the single request row is created.
  const serialsToValidate = serial.split(",").map((s) => s.trim()).filter(Boolean);

  const blocked = await getReversePickupBlockReasons(serialsToValidate);
  const firstBlocked = serialsToValidate.find((s) => blocked.has(s));
  if (firstBlocked) {
    const reason = blocked.get(firstBlocked) ?? "Reverse pickup cannot be raised for this serial.";
    // Name the serial when several share one field (office flow); for a single
    // serial the field the user typed into already makes it obvious.
    throw new Error(serialsToValidate.length > 1 ? `Serial ${firstBlocked}: ${reason}` : reason);
  }

  // Request numbers are reserved atomically in the DB, so two engineers
  // submitting at the same moment always get different values.
  const createdRequest = await prisma.reversePickupRequest.create({
    data: { ...data, requestNumber: await nextReversePickupRequestNumber() },
    select: { id: true, requestNumber: true },
  });

  // The day a reverse pickup request is raised is shown on the Inventory table
  // as "Return Pickup Date". A single office request may cover several serials,
  // so stamp every matching inventory row with the same day.
  await prisma.inventoryItem.updateMany({
    where: { serialNumber: { in: serialsToValidate } },
    data: { returnPickupDate: new Date() },
  });

  const createdPayload = {
    type: "REVERSE_PICKUP_CREATED" as const,
    title: "Reverse pickup raised",
    body: `${createdRequest.requestNumber} (${serialNumber}) is waiting for partner assignment.`,
    href: "/dashboard/logistics",
    dedupeKey: `rp-created:${createdRequest.id}`,
  };
  // The logistics team owns the next step, and the person who raised the
  // request gets a confirmation on their own bell.
  await notifyRoles(["LOGISTICS"], createdPayload);
  await notifyUser(user.id, createdPayload);

  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/inventory");
  redirect("/dashboard/reverse-pickup");
}

/**
 * Corrects the pickup address of a request that is still being set up.
 *
 * The address is what the courier is sent to, so it can only change up to the
 * Docket Assigned stage (see `canEditReversePickupAddress`). Because the delivery
 * challan and the inventory row both hold a copy of that address, all three are
 * updated together — the printed challan, the inventory record and the request
 * never disagree after a correction.
 */
export async function updateReversePickupAddress(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canEdit");

  const id = ((formData.get("id") as string | null) ?? "").trim();
  if (!id) throw new Error("Request id is required.");

  const pickupAddress = ((formData.get("pickupAddress") as string | null) ?? "").trim();
  if (!pickupAddress) throw new Error("Pickup address is required.");

  const text = (name: string): string | null => {
    const value = formData.get(name);
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed || null;
  };

  const landmark = text("landmark");
  const city = text("city");
  const state = text("state");
  const pinCode = text("pinCode");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: {
      status: true,
      displayStatus: true,
      qcCleanResult: true,
      city: true,
      state: true,
      inventoryItemId: true,
    },
  });
  if (!existing) throw new Error("Reverse pickup request not found.");
  if (!canEditReversePickupAddress(existing.status, existing.displayStatus, existing.qcCleanResult)) {
    throw new Error("The pickup address can only be changed up to the Docket Assigned stage.");
  }

  // City and state drive the zone, tier, TAT and expected pickup date, so the SLA
  // chain is re-derived only when they actually change. A street-level correction
  // must not move the promise date.
  const changed = (a: string | null, b: string | null) =>
    (a ?? "").trim().toLowerCase() !== (b ?? "").trim().toLowerCase();
  const sla =
    changed(existing.city, city) || changed(existing.state, state)
      ? await recomputeSlaForRequest(id, { city, state })
      : {};

  const fullAddress = [pickupAddress, city, state, pinCode].filter(Boolean).join(", ");

  await prisma.$transaction(async (tx) => {
    await tx.reversePickupRequest.update({
      where: { id },
      data: { pickupAddress, landmark, city, state, pinCode, ...sla },
    });

    // The DC stores the address as it was when it was generated. Keep that
    // snapshot in step so the PDF a courier carries shows the corrected place.
    await tx.deliveryChallan.updateMany({
      where: { reversePickupRequestId: id },
      data: { shipToLocation: fullAddress },
    });

    // The inventory row carries the same shipping address (it is what the request
    // form prefilled), so future flows and exports see the correction too.
    if (existing.inventoryItemId) {
      await tx.inventoryItem.update({
        where: { id: existing.inventoryItemId },
        data: { shippingAddress: pickupAddress, landMark: landmark, city, state, pinCode },
      });
    }
  });

  revalidatePath(`/dashboard/reverse-pickup/${id}`);
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/finance");
  revalidatePath("/dashboard/inventory");
}

export async function assignPartner(formData: FormData) {
  const user = await getSession();
  requireModuleEditOrReversePickup(user, "logistics");

  const id = formData.get("id") as string;
  const partnerName = formData.get("partnerName") as string;
  const partnerReference = formData.get("partnerReference") as string;

  if (!id || !partnerName) throw new Error("Request ID and partner name are required.");

  await requireReversePickupStatus(id, ["REQUESTED"], "Assigning a partner");

  const updated = await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "PARTNER_ASSIGNED",
      partnerName,
      partnerReference: partnerReference || null,
    },
    select: { requestNumber: true },
  });

  await notifyRoles(["REVERSE_PICKUP"], {
    type: "REVERSE_PICKUP_PARTNER_ASSIGNED",
    title: "Pickup partner assigned",
    body: `${partnerName} assigned to ${updated.requestNumber}.`,
    href: "/dashboard/reverse-pickup",
    dedupeKey: `rp-partner:${id}`,
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/reverse-pickup");
}

// All three handover steps are driven from the Logistics pipeline, so each one
// refreshes both the logistics queue (where the row moves on) and the reverse
// detail page (where the matching "Awaiting ..." card is shown).
export async function requestDc(formData: FormData) {
  const user = await getSession();
  requireModuleEditOrReversePickup(user, "logistics");

  const id = formData.get("id") as string;
  if (!id) throw new Error("Request ID is required.");

  await requireReversePickupStatus(id, ["PARTNER_ASSIGNED"], "Requesting a DC");

  await prisma.reversePickupRequest.update({
    where: { id },
    data: { status: "DC_REQUESTED" },
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/reverse-pickup");
}

export async function requestEwayBill(formData: FormData) {
  const user = await getSession();
  requireModuleEditOrReversePickup(user, "logistics");

  const id = formData.get("id") as string;
  if (!id) throw new Error("Request ID is required.");

  await requireReversePickupStatus(id, ["DC_GENERATED"], "Requesting an e-way bill");

  const updated = await prisma.reversePickupRequest.update({
    where: { id },
    data: { status: "EWAY_BILL_REQUESTED" },
    select: { requestNumber: true },
  });

  await notifyRoles(["FINANCE"], {
    type: "EWAY_BILL_REQUESTED",
    title: "Reverse pickup E-Way Bill requested",
    body: `${updated.requestNumber} is waiting on Finance to generate the E-Way Bill.`,
    href: "/dashboard/finance",
    dedupeKey: `rp-eway-requested:${id}`,
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/reverse-pickup");
}

export async function recordInspection(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canEdit");

  const id = formData.get("id") as string;
  const inspectionRemarks = formData.get("inspectionRemarks") as string;
  const inspectionDate = parseDate(formData.get("inspectionDate") as string);

  if (!id) throw new Error("Request ID is required.");

  await requireReversePickupStatus(id, ["DOCKET_ASSIGNED"], "Recording an inspection");

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "INSPECTED",
      inspectionRemarks: inspectionRemarks || null,
      inspectionDate,
    },
  });

  revalidatePath("/dashboard/reverse-pickup");
}

export async function markAsPickedUp(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canEdit");

  const id = formData.get("id") as string;
  const pickupDate = parseDate(formData.get("pickupDate") as string);
  const docketNumber = formData.get("docketNumber") as string;

  if (!id) throw new Error("Request ID is required.");

  await requireReversePickupStatus(id, ["INSPECTED"], "Marking as picked up");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { docketNumber: true, requestNumber: true },
  });

  // The pickup date is what the SLA verdict is measured against, so the whole
  // derived chain is recomputed here rather than trusting whatever was stored
  // when the request was created.
  const sla = await recomputeSlaForRequest(id, { pickupDate });

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "PICKED_UP",
      pickupDate,
      docketNumber: docketNumber || existing?.docketNumber || null,
      ...sla,
    },
  });

  await notifyRoles(["REVERSE_PICKUP"], {
    type: "REVERSE_PICKUP_PICKED_UP",
    title: "Reverse pickup picked up",
    body: `${existing?.requestNumber ?? "Request"} was picked up${
      pickupDate ? ` on ${pickupDate.toISOString().slice(0, 10)}` : ""
    }.`,
    href: "/dashboard/reverse-pickup",
    dedupeKey: `rp-picked-up:${id}`,
  });

  revalidatePath("/dashboard/reverse-pickup");
}

// Archives the item's current user into assignment history (so it shows up
// under "previous") and returns the unit to stock. Shared by the inward and
// complete steps; the alreadyRecorded check keeps it safe to run twice.
// `assetReceivedDate` is only passed at inward time (Warehouse "Receive at
// Warehouse"); the later completion call leaves the stored date untouched.
async function restockInventoryItem(
  tx: Prisma.TransactionClient,
  inventoryItem: InventoryItem,
  assetReceivedDate?: Date | null,
) {
  if (inventoryItem.employeeName) {
    const alreadyRecorded = await tx.assignmentRecord.findFirst({
      where: {
        inventoryItemId: inventoryItem.id,
        employeeName: inventoryItem.employeeName,
      },
    });
    if (!alreadyRecorded) {
      await tx.assignmentRecord.create({
        data: {
          inventoryItemId: inventoryItem.id,
          employeeName: inventoryItem.employeeName,
          emailId: inventoryItem.emailId,
          mobileNumber: inventoryItem.mobileNumber,
          alternatePhoneNumber: inventoryItem.alternatePhoneNumber,
          shippingAddress: inventoryItem.shippingAddress,
          landMark: inventoryItem.landMark,
          city: inventoryItem.city,
          state: inventoryItem.state,
          pinCode: inventoryItem.pinCode,
          purpose: inventoryItem.purpose,
          requestDate: inventoryItem.requestDate,
          userBaseLocation: inventoryItem.userBaseLocation,
          imageType: inventoryItem.imageType,
          count: inventoryItem.count,
          pwcRemarks: inventoryItem.pwcRemarks,
          trackingStatus: inventoryItem.trackingStatus,
          trackingSubStatus: inventoryItem.trackingSubStatus,
          dcNumber: inventoryItem.dcNumber,
          docketNumber: inventoryItem.docketNumber,
          deliveryDate: inventoryItem.deliveryDate,
          assignedAt: new Date(),
        },
      });
    }
  }

  await tx.inventoryItem.update({
    where: { id: inventoryItem.id },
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
      // Only the inward (receive) call overwrites this; the completion call
      // passes nothing so an already-captured date survives.
      ...(assetReceivedDate ? { assetReceivedDate } : {}),
    },
  });
}

export async function receiveAtWarehouse(formData: FormData) {
  const user = await getSession();
  // Receiving the unit is the Warehouse team's job, driven from their Reverse tab.
  requireModuleEditOrReversePickup(user, "warehouse");

  const id = formData.get("id") as string;
  const warehouseLocation = formData.get("warehouseLocation") as string;
  const receivedDate = parseDate(formData.get("receivedDate") as string);
  const receivedBy = formData.get("receivedBy") as string;

  if (!id || !warehouseLocation) throw new Error("Request ID and warehouse location are required.");

  const request = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!request) throw new Error("Reverse pickup request not found.");

  // Server-side precondition: receiving is only valid straight after pick-up.
  // The UI gates the button, but a stale/double form submit must not re-run the
  // restock side effect once the unit has moved on (e.g. re-assigned).
  const RECEIVABLE_STATUSES = ["PICKED_UP", "IN_TRANSIT"] as const;
  if (!RECEIVABLE_STATUSES.includes(request.status as (typeof RECEIVABLE_STATUSES)[number])) {
    throw new Error(
      `Cannot receive: request is "${request.status}" (expected ${RECEIVABLE_STATUSES.join(" or ")}).`
    );
  }

  await prisma.$transaction(async (tx) => {
    // Re-read both rows inside the transaction so the restock decision and the
    // status flip act on current data, not a possibly stale pre-transaction read.
    const current = await tx.reversePickupRequest.findUnique({
      where: { id },
      select: { inventoryItemId: true, serialNumber: true },
    });
    if (!current) throw new Error("Reverse pickup request not found.");

    const item = current.inventoryItemId
      ? await tx.inventoryItem.findUnique({ where: { id: current.inventoryItemId } })
      : await tx.inventoryItem.findUnique({ where: { serialNumber: current.serialNumber } });

    // Inward = unit is back in our hands: the current user moves to assignment
    // history and the serial becomes warehouse stock again. The day it was
    // received becomes the item's "Asset Received in Warehouse" date.
    if (item) {
      await restockInventoryItem(tx, item, receivedDate ?? new Date());
    }

    // Optimistic status guard: exactly one row may leave RECEIVABLE state.
    const { count } = await tx.reversePickupRequest.updateMany({
      where: { id, status: { in: [...RECEIVABLE_STATUSES] } },
      data: {
        status: "RECEIVED_AT_WAREHOUSE",
        warehouseLocation,
        receivedDate,
        receivedBy: receivedBy || null,
        inventoryItemId: item?.id ?? current.inventoryItemId,
      },
    });
    if (count !== 1) {
      throw new Error("Request already received or status changed — refresh and retry.");
    }
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

// Receiving the unit is the Warehouse team's job, but QC is not recorded here
// any more: the warehouse assigns a QC engineer and the engineer works the queue
// from the Provisioning module. This records that assignment.
export async function assignReverseQcEngineer(formData: FormData) {
  const user = await getSession();
  requireModuleEditOrReversePickup(user, "warehouse");

  const id = formData.get("id") as string;
  const qcEngineer = ((formData.get("qcEngineer") as string) || "").trim();
  const qcLocation = (formData.get("qcLocation") as string) || null;
  const warehouseLocation = (formData.get("warehouseLocation") as string) || null;

  if (!id) throw new Error("Request ID is required.");
  if (!qcEngineer) throw new Error("QC engineer name is required.");

  const request = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!request) throw new Error("Reverse pickup request not found.");
  // Assignment only makes sense once the unit is physically at the warehouse and
  // before the engineer has started recording QC.
  if (request.status !== "RECEIVED_AT_WAREHOUSE") {
    throw new Error("A QC engineer can only be assigned while the unit is awaiting QC at the warehouse.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      qcEngineer,
      qcAssignedAt: new Date(),
      qcLocation,
      ...(warehouseLocation ? { warehouseLocation } : {}),
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
}

// Overall QC result is derived from both stages: FAIL if either stage failed,
// PASS only when both passed, otherwise still pending.
function deriveQcResult(...stageResults: (string | null | undefined)[]) {
  const recorded = stageResults.filter((r): r is string => !!r).map((r) => r.toUpperCase());
  if (recorded.includes("FAIL")) return "FAIL";
  if (stageResults.length > 0 && recorded.length === stageResults.length && recorded.every((r) => r === "PASS")) {
    return "PASS";
  }
  return null;
}

export async function recordCleanQc(formData: FormData) {
  const user = await getSession();
  // Hardware QC is recorded by the assigned QC engineer from their "my tasks"
  // queue (Provisioning module), so accept the provisioning edit grant too.
  requireReverseQcWork(user);

  const id = formData.get("id") as string;
  const qcCleanResult = formData.get("qcCleanResult") as string;
  const qcCleanRemarks = formData.get("qcCleanRemarks") as string;
  const qcCleanDate = parseDate(formData.get("qcCleanDate") as string);
  const qcCleanBy = formData.get("qcCleanBy") as string;

  if (!id || !qcCleanResult) throw new Error("Request ID and Hardware QC result are required.");

  await requireReversePickupStatus(id, ["RECEIVED_AT_WAREHOUSE"], "Recording Hardware QC");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { qcPurgeResult: true, qcEngineer: true },
  });

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "QC_CLEANED",
      qcCleanResult,
      qcCleanRemarks: qcCleanRemarks || null,
      qcCleanDate,
      // The engineer who recorded it, falling back to the assigned engineer or
      // the acting user.
      qcCleanBy: qcCleanBy || existing?.qcEngineer || user?.name || null,
      qcResult: deriveQcResult(qcCleanResult, existing?.qcPurgeResult),
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/provisioning");
}

export async function recordPurgeQc(formData: FormData) {
  const user = await getSession();
  // Software QC is recorded by the assigned QC engineer from their "my tasks"
  // queue (Provisioning module).
  requireReverseQcWork(user);

  const id = formData.get("id") as string;
  const qcPurgeResult = formData.get("qcPurgeResult") as string;
  const qcPurgeRemarks = formData.get("qcPurgeRemarks") as string;
  const qcPurgeDate = parseDate(formData.get("qcPurgeDate") as string);
  const qcPurgeBy = formData.get("qcPurgeBy") as string;

  if (!id || !qcPurgeResult) throw new Error("Request ID and Software QC result are required.");

  await requireReversePickupStatus(id, ["QC_CLEANED"], "Recording Software QC");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { qcCleanResult: true, qcEngineer: true },
  });

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "QC_COMPLETED",
      qcPurgeResult,
      qcPurgeRemarks: qcPurgeRemarks || null,
      qcPurgeDate,
      qcPurgeBy: qcPurgeBy || existing?.qcEngineer || user?.name || null,
      qcResult: deriveQcResult(existing?.qcCleanResult, qcPurgeResult),
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/provisioning");
}

// Raised when a QC stage failed. The request parks here rather than advancing,
// because Blancco Clear refuses to run until both QC stages pass — without this
// state the asset just sat at QC with nothing recording why it could not move.
export async function logHpCase(formData: FormData) {
  const user = await getSession();
  // Logged by the QC engineer when a QC stage fails in their "my tasks" queue
  // (Provisioning module), or by the warehouse team from the Reverse tab.
  requireReverseQcWork(user);
  if (!user) throw new Error("Unauthorized");

  const id = formData.get("id") as string;
  const hpCaseNumber = ((formData.get("hpCaseNumber") as string) || "").trim();
  const hpCaseRemarks = (formData.get("hpCaseRemarks") as string) || null;

  if (!id) throw new Error("Request ID is required.");
  if (!hpCaseNumber) throw new Error("HP case number is required.");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { qcCleanResult: true, qcPurgeResult: true },
  });
  if (!existing) throw new Error("Request not found.");

  if (deriveQcResult(existing.qcCleanResult, existing.qcPurgeResult) !== "FAIL") {
    throw new Error("A case can only be logged with HP after a QC stage has failed.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "CASE_LOGGED_WITH_HP",
      hpCaseNumber,
      hpCaseLoggedAt: new Date(),
      hpCaseLoggedBy: user.name || null,
      hpCaseRemarks,
      // Wiped in case an earlier case on this same row was already resolved.
      hpCaseResolvedAt: null,
      hpCaseResolvedBy: null,
      hpCaseResolvedRemarks: null,
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/provisioning");
}

// Called from the provisioning HP Cases tab once the laptop is back from HP.
// Every field the failed QC run recorded is cleared so the request restarts
// cleanly at Hardware QC; deriveQcResult would otherwise keep reading FAIL and
// leave Blancco blocked.
export async function resolveHpCase(formData: FormData) {
  const user = await getSession();
  if (!user) throw new Error("Unauthorized");
  const canProvisioning = canModuleAction(user.permissions, user.role, "provisioning", "canEdit");
  const canReversePickup = canModuleAction(user.permissions, user.role, "reverse-pickup", "canEdit");
  if (!canProvisioning && !canReversePickup) throw new Error("Permission denied");

  const id = formData.get("id") as string;
  const hpCaseResolvedRemarks = (formData.get("hpCaseResolvedRemarks") as string) || null;

  if (!id) throw new Error("Request ID is required.");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true, hpCaseNumber: true },
  });
  if (!existing) throw new Error("Request not found.");
  if (existing.status !== "CASE_LOGGED_WITH_HP") {
    throw new Error("Only a request with an open HP case can be sent back to QC.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "RECEIVED_AT_WAREHOUSE",
      qcResult: null,
      qcCleanResult: null,
      qcCleanRemarks: null,
      qcCleanDate: null,
      qcCleanBy: null,
      qcPurgeResult: null,
      qcPurgeRemarks: null,
      qcPurgeDate: null,
      qcPurgeBy: null,
      hpCaseResolvedAt: new Date(),
      hpCaseResolvedBy: user.name || null,
      hpCaseResolvedRemarks,
    },
  });

  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard/warehouse");
}

// Blanco is recorded by the same QC engineer who did the QC, from their own
// queue in the Provisioning module — so these actions accept the provisioning
// edit grant. The warehouse only hands the unit over (sendForBlanco below).
export async function sendForBlanco(formData: FormData) {
  const user = await getSession();
  // Handing the unit on to the QC engineer is the Warehouse team's job.
  requireModuleEditOrReversePickup(user, "warehouse");

  const id = formData.get("id") as string;
  if (!id) throw new Error("Request ID is required.");

  const request = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true, qcEngineer: true },
  });
  if (!request) throw new Error("Reverse pickup request not found.");
  if (request.status !== "QC_COMPLETED") {
    throw new Error("A unit can only be sent for Blanco once both QC stages have passed.");
  }
  if (!request.qcEngineer) {
    throw new Error("No QC engineer is assigned to this unit.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: { blancoSentAt: new Date(), blancoSentBy: user?.name || null },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
}

export async function recordBlancoClear(formData: FormData) {
  const user = await getSession();
  // Recorded by the assigned QC engineer from their Blanco queue.
  requireReverseQcWork(user);

  const id = formData.get("id") as string;
  const result = formData.get("blancoClearResult") as string;
  const remarks = formData.get("blancoClearRemarks") as string;
  const clearDate = parseDate(formData.get("blancoClearDate") as string);
  const clearBy = formData.get("blancoClearBy") as string;

  if (!id || !result) throw new Error("Request ID and Blancco Clear result are required.");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true, qcCleanResult: true, qcPurgeResult: true, qcEngineer: true },
  });

  if (deriveQcResult(existing?.qcCleanResult, existing?.qcPurgeResult) !== "PASS") {
    throw new Error("Blancco Clear is blocked until both Hardware QC and Software QC pass.");
  }
  if (existing?.status !== "QC_COMPLETED") {
    throw new Error("Blanco Clear can only be recorded once the unit has been sent for Blanco.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "BLANCO_CLEARED",
      blancoClearResult: result,
      blancoClearRemarks: remarks || null,
      blancoClearDate: clearDate,
      blancoClearBy: clearBy || existing?.qcEngineer || user?.name || null,
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard/reverse-pickup");
}

export async function recordBlancoPurge(formData: FormData) {
  const user = await getSession();
  // Recorded by the assigned QC engineer from their Blanco queue.
  requireReverseQcWork(user);

  const id = formData.get("id") as string;
  const result = formData.get("blancoPurgeResult") as string;
  const remarks = formData.get("blancoPurgeRemarks") as string;
  const purgeDate = parseDate(formData.get("blancoPurgeDate") as string);
  const purgeBy = formData.get("blancoPurgeBy") as string;
  const blancoCertificateUrl = formData.get("blancoCertificateUrl") as string;
  const blancoCertificateDate = parseDate(formData.get("blancoCertificateDate") as string);

  if (!id || !result) throw new Error("Request ID and Blancco Purge result are required.");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true, qcEngineer: true },
  });

  if (existing?.status !== "BLANCO_CLEARED") {
    throw new Error("Blanco Purge can only be recorded after Blanco Clear has been done.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: {
      status: "BLANCO_PURGED",
      blancoPurgeResult: result,
      blancoPurgeRemarks: remarks || null,
      blancoPurgeDate: purgeDate,
      blancoPurgeBy: purgeBy || existing?.qcEngineer || user?.name || null,
      blancoCertificateUrl: blancoCertificateUrl || null,
      blancoCertificateDate,
    },
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/provisioning");
  revalidatePath("/dashboard/reverse-pickup");
}

export async function uploadPodDocument(formData: FormData) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canEdit");

  const id = formData.get("id") as string;
  const podDocumentUrl = formData.get("podDocumentUrl") as string;

  if (!id || !podDocumentUrl) throw new Error("Request ID and POD document URL are required.");

  // The POD is warehouse-side evidence the courier handed the unit over, so it
  // only belongs on a request that has actually reached the warehouse.
  const request = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!request) throw new Error("Reverse pickup request not found.");
  if (!hasReachedWarehouse(request.status)) {
    throw new Error("A POD can only be uploaded once the unit has reached the warehouse.");
  }

  await prisma.reversePickupRequest.update({
    where: { id },
    data: { podDocumentUrl },
  });

  revalidatePath("/dashboard/reverse-pickup");
}

export async function completeReversePickup(formData: FormData) {
  const user = await getSession();
  // The final move back to inventory is driven from the Warehouse Reverse tab.
  requireModuleEditOrReversePickup(user, "warehouse");

  const id = formData.get("id") as string;
  if (!id) throw new Error("Request ID is required.");

  await prisma.$transaction(async (tx) => {
    const request = await tx.reversePickupRequest.findUnique({
      where: { id },
      select: { serialNumber: true, inventoryItemId: true },
    });
    if (!request) throw new Error("Reverse pickup request not found.");

    // Claim completion atomically. A double click or stale tab must not restock
    // the same unit twice. Completion is only valid after Blanco has been
    // purged/certified, matching the Warehouse UI.
    const claimed = await tx.reversePickupRequest.updateMany({
      where: { id, status: { in: ["BLANCO_PURGED", "BLANCO_CERTIFIED"] } },
      data: { status: "COMPLETED", finalDisposition: "RESTOCKED" },
    });
    if (claimed.count === 0) {
      throw new Error("This request cannot be completed from its current status.");
    }

    let inventoryItem = request.inventoryItemId
      ? await tx.inventoryItem.findUnique({ where: { id: request.inventoryItemId } })
      : await tx.inventoryItem.findUnique({ where: { serialNumber: request.serialNumber } });

    if (inventoryItem) {
      // Lock the inventory row so two reverse-pickup requests for the same
      // serial cannot restock it concurrently.
      await tx.$queryRaw`
        SELECT id FROM inventory_items WHERE id = ${inventoryItem.id} FOR UPDATE
      `;
      inventoryItem = await tx.inventoryItem.findUnique({ where: { id: inventoryItem.id } });
      if (inventoryItem) {
        await restockInventoryItem(tx, inventoryItem);
      }
    }

    await tx.reversePickupRequest.update({
      where: { id },
      data: { inventoryItemId: inventoryItem?.id ?? request.inventoryItemId },
    });
  });

  revalidatePath("/dashboard/warehouse");
  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
}

// ─── Logistics / Finance handover actions ───

export async function assignReversePickupDocket(formData: FormData) {
  const user = await getSession();
  // This action is driven from the Logistics dashboard, so it is authorised
  // against the logistics module. A plain LOGISTICS user has no
  // reverse-pickup:canEdit grant and would otherwise be shown the docket queue
  // only to be rejected on submit.
  requirePermission(user, "logistics", "canEdit");

  const id = formData.get("id") as string;
  const docketNumber = formData.get("docketNumber") as string;
  if (!id || !docketNumber) throw new Error("Request ID and docket number are required.");

  // The docket is supplied after the e-way bill is generated (or straight after
  // the docket is requested), matching the Logistics reverse pipeline.
  await requireReversePickupStatus(
    id,
    ["EWAY_BILL_GENERATED", "DOCKET_REQUESTED"],
    "Assigning a docket"
  );

  await prisma.reversePickupRequest.update({
    where: { id },
    data: { docketNumber, status: "DOCKET_ASSIGNED" },
  });

  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard/reverse-pickup");
}

export async function generateReversePickupEwayBill(formData: FormData): Promise<ActionResult> {
  try {
    const user = await getSession();
    requirePermission(user, "reverse-pickup", "canEdit");

    const id = (formData.get("id") as string)?.trim() ?? "";
    const eWayBillNo = (formData.get("eWayBillNo") as string)?.trim() ?? "";
    const eWayBillDocumentUrl = (formData.get("eWayBillDocumentUrl") as string) || null;
    if (!id || !eWayBillNo) {
      return actionFailure("Request ID and e-way bill number are required.");
    }

    const formatError = validateEwayBillNumber(eWayBillNo);
    if (formatError) return actionFailure(formatError);

    // The 12-digit number is unique across the GST portal, so it must be unique
    // here too — otherwise two consignments end up sharing one bill.
    const duplicate = await prisma.reversePickupRequest.findFirst({
      where: { eWayBillNo, id: { not: id } },
      select: { requestNumber: true },
    });
    if (duplicate) {
      return actionFailure(`E-Way Bill number is already used by request ${duplicate.requestNumber}.`);
    }

    // The bill is generated only after Finance has been asked for it.
    const request = await prisma.reversePickupRequest.findUnique({
      where: { id },
      select: { status: true, requestNumber: true },
    });
    if (!request) return actionFailure("Reverse pickup request not found.");
    if (request.status !== "EWAY_BILL_REQUESTED") {
      return actionFailure(
        `Generating an e-way bill is not allowed while the request is "${request.status}" (expected EWAY_BILL_REQUESTED).`
      );
    }

    const claimed = await prisma.reversePickupRequest.updateMany({
      where: { id, status: request.status },
      data: { eWayBillNo, eWayBillDocumentUrl, status: "EWAY_BILL_GENERATED" },
    });
    if (claimed.count === 0) {
      return actionFailure("Request status changed by another user. Please refresh and try again.");
    }

    await notifyRoles(["LOGISTICS", "REVERSE_PICKUP"], {
      type: "EWAY_BILL_GENERATED",
      title: "Reverse pickup E-Way Bill generated",
      body: `${request.requestNumber} is ready for docket assignment.`,
      href: "/dashboard/logistics",
      dedupeKey: `rp-eway-generated:${id}:${eWayBillNo}`,
    });

    revalidatePath("/dashboard/finance");
    revalidatePath("/dashboard/reverse-pickup");
    return actionSuccess();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Unauthorized" || message === "Permission denied") {
      return actionFailure(message);
    }
    console.error("[generateReversePickupEwayBill] failed", { error });
    return actionFailure("Could not generate reverse pickup E-Way Bill. Check the server log for details.");
  }
}

export async function cancelReversePickupShipment(formData: FormData) {
  const user = await getSession();
  requireModuleEditOrReversePickup(user, "logistics");

  const id = ((formData.get("id") as string | null) ?? "").trim();
  if (!id) throw new Error("Request ID is required.");

  const existing = await prisma.reversePickupRequest.findUnique({
    where: { id },
    select: { status: true, displayStatus: true, qcCleanResult: true },
  });
  if (!existing) throw new Error("Reverse pickup request not found.");

  if (!canCancelReversePickupShipment(existing.status, existing.displayStatus, existing.qcCleanResult)) {
    throw new Error("Shipment can only be cancelled up to the Docket Assigned stage.");
  }

  const claimed = await prisma.reversePickupRequest.updateMany({
    where: {
      id,
      status: existing.status,
      NOT: { status: { in: [...TERMINAL_REVERSE_PICKUP_STATUSES] } },
    },
    data: { status: "PICKUP_CANCELLED" },
  });
  if (claimed.count === 0) {
    throw new Error("This request can no longer be cancelled. Refresh and try again.");
  }

  revalidatePath("/dashboard/reverse-pickup");
  revalidatePath(`/dashboard/reverse-pickup/${id}`);
  revalidatePath("/dashboard/logistics");
  revalidatePath("/dashboard");
}

export async function deleteReversePickupRequest(id: string) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canDelete");
  throw new Error("Reverse pickup deletion is disabled for compliance.");
}

export async function lookupInventoryBySerial(serialNumber: string) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canView");

  if (!serialNumber || serialNumber.trim().length === 0) return null;

  const item = await prisma.inventoryItem.findUnique({
    where: { serialNumber: serialNumber.trim() },
    select: {
      model: true,
      entity: true,
      imageType: true,
      employeeName: true,
      emailId: true,
      mobileNumber: true,
      shippingAddress: true,
      landMark: true,
      city: true,
      state: true,
      pinCode: true,
      adaptorAdded: true,
      accessoryHeadsetMouse: true,
      stickerColour: true,
    },
  });

  return item;
}

// ─── Dropdown management (synced via DropdownOption table) ───

const RP_CATEGORIES = [
  "type", "entity", "imageType", "reason",
  "warehouseLocation", "displayStatus", "dependency",
  "courierName", "blanccoYesNo", "partnerName", "disposition",
];

export async function getReversePickupDropdowns() {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canView");

  const options = await prisma.dropdownOption.findMany({
    where: { category: { in: RP_CATEGORIES } },
    orderBy: { value: "asc" },
  });

  return {
    type: options.filter(o => o.category === "type").map(o => o.value),
    entity: options.filter(o => o.category === "entity").map(o => o.value),
    imageType: options.filter(o => o.category === "imageType").map(o => o.value),
    reason: options.filter(o => o.category === "reason").map(o => o.value),
    warehouseLocation: options.filter(o => o.category === "warehouseLocation").map(o => o.value),
    displayStatus: options.filter(o => o.category === "displayStatus").map(o => o.value),
    dependency: options.filter(o => o.category === "dependency").map(o => o.value),
    courierName: options.filter(o => o.category === "courierName").map(o => o.value),
    blanccoYesNo: options.filter(o => o.category === "blanccoYesNo").map(o => o.value),
    partnerName: options.filter(o => o.category === "partnerName").map(o => o.value),
    disposition: options.filter(o => o.category === "disposition").map(o => o.value),
    allOptions: options.map(o => ({ id: o.id, category: o.category, value: o.value })),
  };
}

export async function addReversePickupDropdownOption(category: string, value: string) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canCreate");

  await prisma.dropdownOption.upsert({
    where: { category_value: { category, value } },
    update: {},
    create: { category, value },
  });

  revalidatePath("/dashboard/reverse-pickup");
}

export async function deleteReversePickupDropdownOption(id: string) {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canDelete");

  await prisma.dropdownOption.delete({ where: { id } });

  revalidatePath("/dashboard/reverse-pickup");
}

export async function seedReversePickupDropdowns() {
  const user = await getSession();
  requirePermission(user, "reverse-pickup", "canCreate");

  const { SEED_CATEGORIES } = await import("@/lib/reverse-pickup-config");

  for (const [category, entries] of Object.entries(SEED_CATEGORIES)) {
    await prisma.dropdownOption.createMany({
      data: entries.map((entry) => ({ category, value: entry.value })),
      skipDuplicates: true,
    });
  }

  revalidatePath("/dashboard/reverse-pickup");
}
