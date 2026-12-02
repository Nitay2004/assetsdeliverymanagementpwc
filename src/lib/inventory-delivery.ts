import { isDeployedStatus } from "@/lib/inventory-status";

// Order states that mean the unit is (or was) handed over to the user. INVOICED
// and WARRANTY_UPDATED only happen after delivery, so a latest order sitting in
// one of those states is still evidence that the user currently holds the asset.
const DELIVERED_ORDER_STATUSES = new Set([
  "DELIVERED",
  "DELIVERY_CONFIRMED",
  "INVOICED",
  "WARRANTY_UPDATED",
]);

const DELIVERY_TEXT_PATTERN = /deliver/i;
const NEW_ASSIGNMENT_TRACKING_PATTERN = /^order placed$/i;

export interface InventoryDeliveryState {
  status: string;
  trackingStatus?: string | null;
  latestTrackingStatus?: string | null;
  actualDeliveryDate?: string | Date | null;
  latestDeliveryDate?: string | Date | null;
  deliveryDate?: string | Date | null;
  latestOrderStatus?: string | null;
}

function hasDeliveryDate(value: string | Date | null | undefined): boolean {
  return value !== null && value !== undefined && value !== "";
}

function hasDeliveryText(value: string | null | undefined): boolean {
  return !!value && DELIVERY_TEXT_PATTERN.test(value);
}

export function isDeliveredOrderStatus(status: string | null | undefined): boolean {
  return !!status && DELIVERED_ORDER_STATUSES.has(status);
}

// Whether the asset is CURRENTLY with a user and has been delivered. A latest
// order status, when present, is authoritative: historical delivery dates stay
// on the item after a redeployment, so they must not make a new, in-transit
// assignment look delivered. Only rows with no linked order fall back to the
// tracking text / delivery dates.
export function isCurrentlyDeliveredToUser(item: InventoryDeliveryState): boolean {
  if (!isDeployedStatus(item.status)) return false;

  if (item.latestOrderStatus) {
    if (!isDeliveredOrderStatus(item.latestOrderStatus)) return false;
    // Reassigning a returned asset updates the item to "Order Placed" before a
    // new order exists. The latest linked order is still the previous delivered
    // one in that window, so it must not be mistaken for the current delivery.
    return !NEW_ASSIGNMENT_TRACKING_PATTERN.test(item.trackingStatus?.trim() ?? "");
  }

  return (
    hasDeliveryText(item.trackingStatus) ||
    hasDeliveryText(item.latestTrackingStatus) ||
    hasDeliveryDate(item.actualDeliveryDate) ||
    hasDeliveryDate(item.latestDeliveryDate) ||
    hasDeliveryDate(item.deliveryDate)
  );
}

export function reversePickupRequiredMessage(
  serialNumber?: string | null,
  employeeName?: string | null,
): string {
  const asset = serialNumber ? `${serialNumber} is` : "This asset is";
  const holder = employeeName ? `currently delivered to ${employeeName}` : "currently delivered to a user";
  return `${asset} ${holder}. Raise a reverse pickup request and receive it at the warehouse before returning it to stock.`;
}
