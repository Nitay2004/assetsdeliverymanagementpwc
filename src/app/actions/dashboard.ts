"use server";

import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/auth";
import { requireAnyModuleView } from "@/lib/permissions";
import {
  DASHBOARD_STAGE_WHERE,
  type DashboardInventoryStage,
} from "@/lib/dashboard-pipeline";
import { dashboardCreatedAt, type DashboardDateRange } from "@/lib/dashboard-date-range";
import { reverseCancelledWhere } from "@/lib/dashboard-reverse";
import type { OrderStatus, ReversePickupStatus, InventoryStatus, Prisma } from "@prisma/client";

export interface TableOrderData {
  id: string;
  clientName: string;
  deliveryLocation: string;
  totalQuantity: number;
  status: string;
  dcNumber: string | null;
  assets: { id: string; inventoryItem: { serialNumber: string } | null }[];
  dockets: { docketNumber: string | null }[];
}

export async function getOrdersByStatus(
  statuses: OrderStatus[],
  page: number = 1,
  limit: number = 50,
  dateRange?: DashboardDateRange
): Promise<{ orders: TableOrderData[]; total: number }> {
  const user = await requireAuth();
  // The dashboard itself is gated on inventory view, so inventory must stay in
  // this list or an inventory-only account could open a card but not its table.
  requireAnyModuleView(user, [
    "inventory",
    "assigned-assets",
    "warehouse",
    "provisioning",
    "finance",
    "logistics",
  ]);
  const skip = (page - 1) * limit;
  const createdAt = dashboardCreatedAt(dateRange);
  const where: Prisma.OrderWhereInput = {
    status: { in: statuses },
    ...(createdAt ? { createdAt } : {}),
  };

  const [rawOrders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: {
        assets: { include: { inventoryItem: true } },
        dockets: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.order.count({ where }),
  ]);

  const orders = rawOrders.map(o => ({
    id: o.id,
    clientName: o.clientName,
    deliveryLocation: o.deliveryLocation,
    totalQuantity: o.totalQuantity,
    status: o.status,
    dcNumber: o.dcNumber,
    assets: o.assets.map(a => ({
      id: a.id,
      inventoryItem: a.inventoryItem ? { serialNumber: a.inventoryItem.serialNumber } : null,
    })),
    dockets: o.dockets.map(d => ({ docketNumber: d.docketNumber })),
  }));

  return { orders, total };
}

export interface TableReverseData {
  id: string;
  requestNumber: string;
  employeeName: string;
  serialNumber: string;
  model: string;
  status: string;
  sla: string | null;
  caseId: string | null;
  remark: string | null;
}

export async function getReversePickupsByStatus(
  statuses: ReversePickupStatus[],
  page: number = 1,
  limit: number = 50,
  options?: { dateRange?: DashboardDateRange; sla?: string | null }
): Promise<{ items: TableReverseData[]; total: number }> {
  const user = await requireAuth();
  requireAnyModuleView(user, ["reverse-pickup"]);
  const skip = (page - 1) * limit;
  const createdAt = dashboardCreatedAt(options?.dateRange);
  const where: Prisma.ReversePickupRequestWhereInput = {
    status: { in: statuses },
    ...(createdAt ? { createdAt } : {}),
  };
  if (options?.sla) {
    where.sla = { equals: options.sla, mode: "insensitive" };
  }

  const [raw, total] = await Promise.all([
    prisma.reversePickupRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.reversePickupRequest.count({ where }),
  ]);

  const items = raw.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    employeeName: r.employeeName,
    serialNumber: r.serialNumber,
    model: r.model,
    status: r.status,
    sla: r.sla,
    caseId: r.caseId,
    remark: r.remark,
  }));

  return { items, total };
}

export async function getCancelledReversePickups(
  page: number = 1,
  limit: number = 50,
  dateRange?: DashboardDateRange
): Promise<{ items: TableReverseData[]; total: number }> {
  const user = await requireAuth();
  requireAnyModuleView(user, ["reverse-pickup"]);
  const skip = (page - 1) * limit;
  const createdAt = dashboardCreatedAt(dateRange);
  // Same predicate the "Pick-ups Cancelled" card count uses.
  const where: Prisma.ReversePickupRequestWhereInput = {
    ...reverseCancelledWhere(),
    ...(createdAt ? { createdAt } : {}),
  };

  const [raw, total] = await Promise.all([
    prisma.reversePickupRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.reversePickupRequest.count({ where }),
  ]);

  const items = raw.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    employeeName: r.employeeName,
    serialNumber: r.serialNumber,
    model: r.model,
    status: r.status,
    sla: r.sla,
    caseId: r.caseId,
    remark: r.remark,
  }));

  return { items, total };
}

export interface TableInventoryData {
  id: string;
  serialNumber: string;
  model: string;
  employeeName: string | null;
  status: string;
  slaStatus: string | null;
}

export async function getInventoryBySlaStatus(
  slaValue: string,
  page: number = 1,
  limit: number = 50,
  dateRange?: DashboardDateRange
): Promise<{ items: TableInventoryData[]; total: number }> {
  const user = await requireAuth();
  requireAnyModuleView(user, ["inventory"]);
  const skip = (page - 1) * limit;
  const createdAt = dashboardCreatedAt(dateRange);
  const where: Prisma.InventoryItemWhereInput = {
    slaStatus: { equals: slaValue, mode: "insensitive" },
    ...(createdAt ? { createdAt } : {}),
  };

  const [raw, total] = await Promise.all([
    prisma.inventoryItem.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.inventoryItem.count({ where }),
  ]);

  const items = raw.map(i => ({
    id: i.id,
    serialNumber: i.serialNumber,
    model: i.model,
    employeeName: i.employeeName,
    status: i.status,
    slaStatus: i.slaStatus,
  }));

  return { items, total };
}

export interface TableInventoryStatusData {
  id: string;
  serialNumber: string;
  model: string;
  employeeName: string | null;
  status: string;
  invoicingWarehouse: string | null;
  createdAt: string | null;
}

export async function getInventoryByStatus(
  status: string,
  page: number = 1,
  limit: number = 50,
  dateRange?: DashboardDateRange
): Promise<{ items: TableInventoryStatusData[]; total: number }> {
  const user = await requireAuth();
  requireAnyModuleView(user, ["inventory"]);
  const skip = (page - 1) * limit;
  const statusFilter: InventoryStatus = status as InventoryStatus;
  const createdAt = dashboardCreatedAt(dateRange);
  const where: Prisma.InventoryItemWhereInput = {
    status: { equals: statusFilter },
    ...(createdAt ? { createdAt } : {}),
  };

  const [raw, total] = await Promise.all([
    prisma.inventoryItem.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.inventoryItem.count({ where }),
  ]);

  const items = raw.map(i => ({
    id: i.id,
    serialNumber: i.serialNumber,
    model: i.model,
    employeeName: i.employeeName,
    status: i.status,
    invoicingWarehouse: i.invoicingWarehouse,
    createdAt: i.createdAt ? i.createdAt.toISOString() : null,
  }));

  return { items, total };
}

export interface TableInventoryDeliveryData {
  id: string;
  serialNumber: string;
  model: string;
  employeeName: string | null;
  status: string;
  trackingStatus: string | null;
  trackingSubStatus: string | null;
  city: string | null;
  state: string | null;
  dcNumber: string | null;
}

export async function getInventoryItemsByStage(
  stage: DashboardInventoryStage,
  page: number = 1,
  limit: number = 50,
  dateRange?: DashboardDateRange
): Promise<{ items: TableInventoryDeliveryData[]; total: number }> {
  const user = await requireAuth();
  requireAnyModuleView(user, ["inventory"]);
  const skip = (page - 1) * limit;

  // Reuse the exact predicates the card counts come from. Otherwise the modal's
  // row count drifts from the number printed on the card (double-counted or
  // missing rows, especially for delivery-date-only Excel rows).
  const stageWhere = DASHBOARD_STAGE_WHERE[stage];
  const createdAt = dashboardCreatedAt(dateRange);
  const where: Prisma.InventoryItemWhereInput = createdAt
    ? { AND: [stageWhere, { createdAt }] }
    : stageWhere;

  const [raw, total] = await Promise.all([
    prisma.inventoryItem.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.inventoryItem.count({ where }),
  ]);

  const items = raw.map(i => ({
    id: i.id,
    serialNumber: i.serialNumber,
    model: i.model,
    employeeName: i.employeeName,
    status: i.status,
    trackingStatus: i.trackingStatus,
    trackingSubStatus: i.trackingSubStatus,
    city: i.city,
    state: i.state,
    dcNumber: i.dcNumber,
  }));

  return { items, total };
}
