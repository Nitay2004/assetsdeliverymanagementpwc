import type { Prisma, ReversePickupStatus } from "@prisma/client";

// Single source of truth for the dashboard's reverse-shipment buckets.
//
// Before this file existed the card counts and the modal status lists were
// written out separately, so they drifted: CASE_LOGGED_WITH_HP was counted on
// the "Total Request" card but missing from its table, BLANCO_CERTIFIED was in
// the QC table but not in the QC count, and PICKED_UP appeared in both the
// "Pick-ups Done" and "In-Transit" cards. Both sides now import from here.

/** Every ReversePickupStatus value — used by the Total Request card/modal. */
export const REVERSE_ALL_STATUSES: ReversePickupStatus[] = [
  "REQUESTED",
  "PARTNER_ASSIGNED",
  "DOCKET_REQUESTED",
  "DOCKET_ASSIGNED",
  "INSPECTED",
  "PICKED_UP",
  "PICKUP_CANCELLED",
  "DUPLICATE",
  "ALREADY_SUBMITTED_TO_PWC_OFFICE",
  "PENDING",
  "PWC_CONFIRMATION_AWAITED",
  "GATEPASS_PENDING",
  "ALIGN_FOR_PICKUP",
  "IN_TRANSIT",
  "ON_HOLD",
  "RTO_CASE",
  "LOST_DEVICE",
  "RECEIVED_AT_WAREHOUSE",
  "QC_CLEANED",
  "QC_COMPLETED",
  "CASE_LOGGED_WITH_HP",
  "DC_REQUESTED",
  "DC_GENERATED",
  "EWAY_BILL_REQUESTED",
  "EWAY_BILL_GENERATED",
  "BLANCO_CLEARED",
  "BLANCO_PURGED",
  "BLANCO_CERTIFIED",
  "COMPLETED",
];

/**
 * Pickup is complete. PICKED_UP is shown only here; it is intentionally no
 * longer part of the In-Transit bucket so one request is never counted twice.
 */
export const REVERSE_PICKUPS_DONE_STATUSES: ReversePickupStatus[] = ["PICKED_UP", "COMPLETED"];

/** Still moving/being handed over before the warehouse receives it. */
export const REVERSE_IN_TRANSIT_STATUSES: ReversePickupStatus[] = [
  "DOCKET_REQUESTED",
  "DOCKET_ASSIGNED",
  "INSPECTED",
  "DC_REQUESTED",
  "DC_GENERATED",
  "EWAY_BILL_REQUESTED",
  "EWAY_BILL_GENERATED",
  "IN_TRANSIT",
];

export const REVERSE_RECEIVED_STATUSES: ReversePickupStatus[] = [
  "RECEIVED_AT_WAREHOUSE",
  "COMPLETED",
];

/** Hardware/software QC plus the Blancco stages, including the final cert. */
export const REVERSE_QC_STATUSES: ReversePickupStatus[] = [
  "QC_CLEANED",
  "QC_COMPLETED",
  "BLANCO_CLEARED",
  "BLANCO_PURGED",
  "BLANCO_CERTIFIED",
];

/**
 * A request is cancelled when its status is PICKUP_CANCELLED or its remark
 * mentions a cancellation. The card count and the cancelled table both use
 * this exact predicate.
 */
export function reverseCancelledWhere(): Prisma.ReversePickupRequestWhereInput {
  return {
    OR: [
      { status: "PICKUP_CANCELLED" },
      { remark: { contains: "cancel", mode: "insensitive" } },
    ],
  };
}
