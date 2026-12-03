import { Prisma, type InventoryStatus, type OrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { UNSYNCED_DELIVERED_INVENTORY_WHERE } from "@/lib/inventory-order-materialize";
import { ORDER_STATUS_LABELS, ORDER_STATUS_COLORS } from "@/lib/order-status";

// ─────────────────────────────────────────────────────────────────────────────
// Single source of truth for the dashboard's forward-flow card numbers.
//
// Bulk Excel imports create InventoryItem rows only. The materializer turns some
// of them into Order/Asset/Docket records, but it is deliberately capped per
// run, so a backlog can exist between two syncs. Counting Orders alone made the
// cards lag behind reality; counting raw inventory alone double-counted
// whatever was already materialised.
//
// The rule here is: each physical unit is counted exactly once —
//   • if it has an Asset link, it is represented by its Order;
//   • otherwise it is counted from Inventory, in the stage its own evidence
//     proves (warehouse / in transit / delivered / RTO).
// The stage predicates below are mutually exclusive for the four fallback
// buckets, so a unit can never inflate two cards.
//
// The warehouse bucket deliberately includes items that were assigned to a user
// in Inventory but are not in an order yet. That assignment (status
// SHIPPED_TO_USER/ASSET_REDEPLOYED, trackingStatus "Order Placed") is the start
// of the flow; "Send to Warehouse" later turns the same row into an
// ORDER_PLACED order. Treating the deployed status as "delivered" hid that
// backlog and left In Warehouse Allocation at 0.
//
// The cards that combine both sources (warehouse, transit, delivered, RTO) add
// the order count to the matching inventory bucket. The card subtitle shows the
// split ("X orders + Y inventory") so it is obvious that Excel imports are
// included even before they are materialised into orders.
// ─────────────────────────────────────────────────────────────────────────────

export const DASHBOARD_IN_TRANSIT_KEYWORDS = ["in transit", "dispatched", "shipped", "handed over"];
export const DASHBOARD_RTO_KEYWORDS = ["rto", "return to origin"];

const NO_ASSET_LINK: Prisma.InventoryItemWhereInput = { assets: { none: {} } };

// Proof that a unit actually reached the user. InventoryStatus values
// SHIPPED_TO_USER / ASSET_REDEPLOYED only mean "assigned and shipped", so they
// must not count as delivered: the same row still has to move through transit.
// The materializer keeps its broader predicate (it also backfills dispatched
// orders); the dashboard needs this strict one.
const DASHBOARD_DELIVERED_OR: Prisma.InventoryItemWhereInput[] = [
  { trackingStatus: { contains: "deliver", mode: "insensitive" } },
  { trackingSubStatus: { contains: "deliver", mode: "insensitive" } },
  { latestTrackingStatus: { contains: "deliver", mode: "insensitive" } },
  { actualDeliveryDate: { not: null } },
  { latestDeliveryDate: { not: null } },
  { deliveryDate: { not: null } },
];

// Delivery evidence wins over transit/RTO text: a row with a delivery date or a
// "delivered" tracking entry is delivered, whatever else its columns say.
const NOT_DELIVERED: Prisma.InventoryItemWhereInput = { NOT: { OR: DASHBOARD_DELIVERED_OR } };

function trackingMatches(keywords: string[]): Prisma.InventoryItemWhereInput {
  return {
    OR: keywords.flatMap(keyword => [
      { trackingStatus: { contains: keyword, mode: "insensitive" as const } },
      { trackingSubStatus: { contains: keyword, mode: "insensitive" as const } },
      { latestTrackingStatus: { contains: keyword, mode: "insensitive" as const } },
    ]),
  };
}

export const UNSYNCED_DELIVERED_WHERE: Prisma.InventoryItemWhereInput = {
  AND: [NO_ASSET_LINK, { OR: DASHBOARD_DELIVERED_OR }],
};

export const UNSYNCED_IN_TRANSIT_WHERE: Prisma.InventoryItemWhereInput = {
  AND: [
    NO_ASSET_LINK,
    NOT_DELIVERED,
    {
      NOT: trackingMatches(DASHBOARD_RTO_KEYWORDS),
    },
    trackingMatches(DASHBOARD_IN_TRANSIT_KEYWORDS),
  ],
};

export const UNSYNCED_RTO_WHERE: Prisma.InventoryItemWhereInput = {
  AND: [NO_ASSET_LINK, NOT_DELIVERED, trackingMatches(DASHBOARD_RTO_KEYWORDS)],
};

// Inventory statuses that are not forward-flow work: defective/retired units are
// write-offs, and QC_PENDING items sit in the warehouse QC queue instead of the
// allocation queue. Everything else that has no delivery/transit/RTO evidence is
// warehouse work — including assigned rows still waiting for "Send to Warehouse".
const WAREHOUSE_EXCLUDED_STATUSES: InventoryStatus[] = ["DEFECTIVE", "RETIRED", "QC_PENDING"];

// Warehouse stock that no order represents yet. Delivery/transit/RTO evidence is
// stripped out so a unit can only ever appear in one forward bucket.
export const UNSYNCED_WAREHOUSE_WHERE: Prisma.InventoryItemWhereInput = {
  AND: [
    NO_ASSET_LINK,
    NOT_DELIVERED,
    { NOT: trackingMatches(DASHBOARD_IN_TRANSIT_KEYWORDS) },
    { NOT: trackingMatches(DASHBOARD_RTO_KEYWORDS) },
    { status: { notIn: WAREHOUSE_EXCLUDED_STATUSES } },
  ],
};

/**
 * The four inventory-backed forward buckets. They are mutually exclusive, which
 * is what keeps the combined card totals (order + inventory) from double
 * counting a single physical unit.
 */
export type DashboardInventoryStage = "warehouse" | "in-transit" | "delivered" | "rto";

export const DASHBOARD_STAGE_WHERE: Record<
  DashboardInventoryStage,
  Prisma.InventoryItemWhereInput
> = {
  warehouse: UNSYNCED_WAREHOUSE_WHERE,
  "in-transit": UNSYNCED_IN_TRANSIT_WHERE,
  delivered: UNSYNCED_DELIVERED_WHERE,
  rto: UNSYNCED_RTO_WHERE,
};

export interface ForwardInventoryCounts {
  warehouse: number;
  inTransit: number;
  delivered: number;
  rto: number;
}

export interface ForwardPipelineCounts {
  inWarehouseAllocation: number;
  inProvisioning: number;
  packedAndLabelled: number;
  inTransit: number;
  delivered: number;
  rto: number;
  /** Units still waiting to be turned into orders — shown next to the sync button. */
  pendingMaterialization: number;
  pipelineData: { status: string; count: number; color: string }[];
  totalOrders: number;
  /** Raw per-status Order counts, used by the module quick-links. */
  statusCounts: Record<OrderStatus, number>;
  /** Inventory-only part of each combined forward card, for the card subtitles. */
  inventoryCounts: ForwardInventoryCounts;
}

/**
 * Computes every forward-flow card from one consistent snapshot.
 * `createdAt` is the optional DateRangePicker filter and is applied to both the
 * Order and InventoryItem queries so the two sources stay comparable.
 *
 * Each combined card adds two disjoint sources:
 *   • Orders created/advanced inside the app;
 *   • Inventory rows (mostly Excel imports) that no order represents yet.
 */
export async function getForwardPipelineCounts(createdAt?: Record<string, Date>): Promise<ForwardPipelineCounts> {
  const orderWhere: Prisma.OrderWhereInput = createdAt ? { createdAt } : {};
  const inventoryScope: Prisma.InventoryItemWhereInput = createdAt ? { createdAt } : {};

  const [orderStatuses, unsyncedWarehouse, unsyncedDelivered, unsyncedInTransit, unsyncedRto, pendingSync] = await Promise.all([
    prisma.order.groupBy({
      by: ["status"],
      where: orderWhere,
      _count: { _all: true },
    }),
    prisma.inventoryItem.count({
      where: { AND: [inventoryScope, UNSYNCED_WAREHOUSE_WHERE] },
    }),
    prisma.inventoryItem.count({
      where: { AND: [inventoryScope, UNSYNCED_DELIVERED_WHERE] },
    }),
    prisma.inventoryItem.count({
      where: { AND: [inventoryScope, UNSYNCED_IN_TRANSIT_WHERE] },
    }),
    prisma.inventoryItem.count({
      where: { AND: [inventoryScope, UNSYNCED_RTO_WHERE] },
    }),
    // The sync button still works off the materializer's broader predicate: it
    // also picks up rows that are only "shipped/assigned" so they become
    // dispatched orders. Keep that count separate from the dashboard cards.
    prisma.inventoryItem.count({
      where: { AND: [inventoryScope, UNSYNCED_DELIVERED_INVENTORY_WHERE] },
    }),
  ]);

  const orderCounts = new Map(orderStatuses.map(row => [row.status, row._count._all]));
  const count = (status: OrderStatus) => orderCounts.get(status) ?? 0;
  const totalOrders = orderStatuses.reduce((sum, row) => sum + row._count._all, 0);

  const inventoryCounts: ForwardInventoryCounts = {
    warehouse: unsyncedWarehouse,
    inTransit: unsyncedInTransit,
    delivered: unsyncedDelivered,
    rto: unsyncedRto,
  };

  // The chart shows the same combined picture as the cards: order stages plus the
  // Excel-only units that are not materialised into orders yet.
  const pipelineData = [
    ...Array.from(orderCounts.entries()).map(([status, value]) => ({
      status: ORDER_STATUS_LABELS[status] ?? status,
      count: value,
      color: ORDER_STATUS_COLORS[status] ?? "#94a3b8",
    })),
    { status: "In Warehouse (Inventory)", count: unsyncedWarehouse, color: "#94a3b8" },
    { status: "In Transit (Inventory)", count: unsyncedInTransit, color: "#fb923c" },
    { status: "Delivered (Inventory)", count: unsyncedDelivered, color: "#4ade80" },
    { status: "RTO (Inventory)", count: unsyncedRto, color: "#f87171" },
  ]
    .filter(row => row.count > 0)
    .sort((a, b) => b.count - a.count);

  return {
    inWarehouseAllocation: count("ORDER_PLACED") + unsyncedWarehouse,
    inProvisioning: count("ALLOCATED") + count("IN_PROVISIONING"),
    packedAndLabelled: count("PACKED_AND_LABELLED"),
    inTransit: count("DISPATCHED") + unsyncedInTransit,
    delivered: count("DELIVERED") + count("DELIVERY_CONFIRMED") + unsyncedDelivered,
    rto: (
      ["RTO", "RTO_DC_REQUESTED", "RTO_DC_GENERATED", "RTO_EWAY_BILL_REQUESTED",
       "RTO_EWAY_BILL_GENERATED", "RTO_IN_TRANSIT", "RTO_DELIVERED_TO_WAREHOUSE"] as const
    ).reduce((sum, status) => sum + count(status), 0) + unsyncedRto,
    pendingMaterialization: pendingSync,
    pipelineData,
    totalOrders,
    statusCounts: Object.fromEntries(
      (Object.keys(ORDER_STATUS_LABELS) as OrderStatus[]).map(status => [status, count(status)])
    ) as Record<OrderStatus, number>,
    inventoryCounts,
  };
}
