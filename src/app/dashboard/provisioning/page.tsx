import { prisma } from "@/lib/prisma";
import { requirePageAccess } from "@/lib/page-access";
import { redirect } from "next/navigation";
import { CheckCircle, Clock, Wrench, User, Upload } from "lucide-react";
import Link from "next/link";
import { ProvisioningTable } from "@/components/provisioning/provisioning-table";
import { PaginationBar } from "@/components/shared/pagination-bar";
import { ProvisioningExportButton } from "@/components/provisioning/provisioning-export-button";
import { QcWorkTable } from "@/components/provisioning/qc-work-table";
import { ReverseQcTable, type ReverseQcItem } from "@/components/provisioning/reverse-qc-table";
import { ReverseBlancoTable, type ReverseBlancoItem } from "@/components/provisioning/reverse-blanco-table";
import { HpCasesTable, type HpCaseItem } from "@/components/provisioning/hp-cases-table";
import { ProvisioningTabs } from "@/components/provisioning/provisioning-tabs";
import { ReverseQcSubTabs } from "@/components/provisioning/reverse-qc-sub-tabs";
import { type QcItem } from "@/components/qc/qc-panel";
import { parseColumnFilters, blankTokenConditions, collectBlankTokenConditions, andFilterConditions } from "@/lib/column-filters";
import { FORWARD_PROVISIONING_STATUSES, ACTIVE_PROVISIONING_STATUSES, HANDED_OVER_STATUSES } from "@/lib/order-status";
import {
  REVERSE_QC_HARDWARE_STATUSES,
  REVERSE_QC_SOFTWARE_STATUSES,
  REVERSE_BLANCO_CLEAR_STATUSES,
  REVERSE_BLANCO_PURGE_STATUSES,
  REVERSE_QC_HARDWARE_PENDING_STATUSES,
  REVERSE_QC_SOFTWARE_PENDING_STATUSES,
  HP_CASE_PENDING_STATUSES,
} from "@/lib/reverse-pickup-config";
import type { Prisma, ReversePickupStatus } from "@prisma/client";

const PROVISIONING_FILTER_KEYS = ["serialNumber", "model", "imageType", "stickerColour", "clientName", "engineerName", "warehouseLocation", "provisioningLocation", "assetStatus"];
const QC_FILTER_KEYS = ["serialNumber", "model", "employeeName", "invoicingWarehouse", "qcCleanResult", "qcPurgeResult"];
// Reverse QC sub-tabs are namespaced with `rqc` prefix
const REVERSE_QC_FILTER_KEYS = ["rqcserial", "rqcmodel", "rqcemployee", "rqcwarehouse", "rqcclean", "rqcpurge"];
// The Blanco sub-tab keeps its own `rbl` namespace so its filters do not bleed
// into the Hardware / Software QC sub-tabs.
const REVERSE_BLANCO_FILTER_KEYS = ["rblserial", "rblmodel", "rblemployee", "rblwarehouse", "rblclear", "rblpurge"];

function safeISO(date: Date | null | undefined): string | null {
  if (!date) return null;
  const t = date.getTime();
  return isNaN(t) ? null : date.toISOString();
}

export default async function ProvisioningPage(props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const searchParams = await props.searchParams;
  const page = Math.max(1, parseInt(typeof searchParams.page === "string" ? searchParams.page : "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(typeof searchParams.limit === "string" ? searchParams.limit : "25", 10) || 25));
  const rqcPage = Math.max(1, parseInt(typeof searchParams.rqcpage === "string" ? searchParams.rqcpage : "1", 10) || 1);
  const rqcLimit = Math.min(100, Math.max(1, parseInt(typeof searchParams.rqclimit === "string" ? searchParams.rqclimit : "25", 10) || 25));
  const selectedId = typeof searchParams.selected === "string" ? searchParams.selected : undefined;
  const search = typeof searchParams.search === "string" ? searchParams.search.trim() : "";
  const selectedEngineer = typeof searchParams.engineer === "string" ? searchParams.engineer : "";
  const rawTab = typeof searchParams.tab === "string" ? searchParams.tab : "";
  const activeTab = rawTab === "qc" || rawTab === "hp" || rawTab === "reverseqc" ? rawTab : "provisioning";
  const rqcSubTab = (typeof searchParams.rqctab === "string" && (searchParams.rqctab === "hardware" || searchParams.rqctab === "software" || searchParams.rqctab === "blanco"))
    ? searchParams.rqctab
    : "hardware";
  const user = await requirePageAccess("provisioning");
  const canManage = !!(user && (user.role === "ADMIN" || user.role === "PROVISIONING"));

  if (selectedId) {
    const selOrder = await prisma.order.findUnique({
      where: { id: selectedId },
      select: { updatedAt: true, status: true },
    });
    if (selOrder && !FORWARD_PROVISIONING_STATUSES.includes(selOrder.status)) {
      const pos = await prisma.order.count({
        where: { status: { in: FORWARD_PROVISIONING_STATUSES }, updatedAt: { gt: selOrder.updatedAt } },
      });
      const correctPage = Math.floor(pos / limit) + 1;
      if (correctPage !== page) {
        redirect(`/dashboard/provisioning?page=${correctPage}&limit=${limit}&selected=${selectedId}`);
      }
    }
  }

  // Cumulative forward window (see FORWARD_PROVISIONING_STATUSES): every order
  // from allocation onwards stays listed, split into active / handed over /
  // further stages below.
  const baseWhere: Prisma.OrderWhereInput = { status: { in: FORWARD_PROVISIONING_STATUSES } };
  const where: Prisma.OrderWhereInput = search ? {
    ...baseWhere,
    OR: [
      { clientName: { contains: search, mode: "insensitive" as const } },
      { deliveryLocation: { contains: search, mode: "insensitive" as const } },
      { engineerName: { contains: search, mode: "insensitive" as const } },
      { warehouseLocation: { contains: search, mode: "insensitive" as const } },
      { provisioningLocation: { contains: search, mode: "insensitive" as const } },
      { assets: { some: { inventoryItem: { serialNumber: { contains: search, mode: "insensitive" as const } } } } },
      { assets: { some: { inventoryItem: { model: { contains: search, mode: "insensitive" as const } } } } },
    ],
  } : baseWhere;

  const columnFilters = parseColumnFilters(searchParams, PROVISIONING_FILTER_KEYS);
  const assetFilters: Prisma.AssetWhereInput[] = [];
  if (columnFilters.serialNumber) assetFilters.push({ inventoryItem: { serialNumber: { in: columnFilters.serialNumber } } });
  if (columnFilters.model) assetFilters.push({ inventoryItem: { model: { in: columnFilters.model } } });
  const nestedBlank = (field: string, selected: string[]) => ({
    OR: blankTokenConditions(field, selected).map(condition => ({ inventoryItem: condition })),
  });
  if (columnFilters.imageType) assetFilters.push(nestedBlank("imageType", columnFilters.imageType));
  if (columnFilters.stickerColour) assetFilters.push(nestedBlank("stickerColour", columnFilters.stickerColour));
  if (columnFilters.assetStatus) assetFilters.push({ status: { in: columnFilters.assetStatus } });
  if (assetFilters.length) where.assets = { some: { AND: assetFilters } };
  if (columnFilters.clientName) where.clientName = { in: columnFilters.clientName };
  andFilterConditions(where, collectBlankTokenConditions(columnFilters, {
    engineerName: "engineerName",
    warehouseLocation: "warehouseLocation",
    provisioningLocation: "provisioningLocation",
  }));

  const totalCount = await prisma.order.count({ where });
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  const safePage = Math.min(page, totalPages);

  const orders = await prisma.order.findMany({
    where,
    include: {
      assets: {
        include: { inventoryItem: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: (safePage - 1) * limit,
    take: limit,
  });

  const [serialNumberGroups, modelGroups, imageTypeGroups, stickerColourGroups, assetStatusGroups, clientNameGroups, engineerNameGroups, warehouseLocationGroups, provisioningLocationGroups] = await Promise.all([
    prisma.inventoryItem.groupBy({
      by: ["serialNumber"],
      where: { assets: { some: { order: where } } },
      _count: { _all: true },
    }),
    prisma.inventoryItem.groupBy({
      by: ["model"],
      where: { assets: { some: { order: where } } },
      _count: { _all: true },
    }),
    prisma.inventoryItem.groupBy({
      by: ["imageType"],
      where: { assets: { some: { order: where } } },
      _count: { _all: true },
    }),
    prisma.inventoryItem.groupBy({
      by: ["stickerColour"],
      where: { assets: { some: { order: where } } },
      _count: { _all: true },
    }),
    prisma.asset.groupBy({
      by: ["status"],
      where: { order: where },
      _count: { _all: true },
    }),
    prisma.order.groupBy({ by: ["clientName"], where, _count: { _all: true } }),
    prisma.order.groupBy({ by: ["engineerName"], where, _count: { _all: true } }),
    prisma.order.groupBy({ by: ["warehouseLocation"], where, _count: { _all: true } }),
    prisma.order.groupBy({ by: ["provisioningLocation"], where, _count: { _all: true } }),
  ]);

  const columnFilterValues: Record<string, { value: string; count: number }[]> = {};
  columnFilterValues.serialNumber = serialNumberGroups
    .map(r => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.model = modelGroups
    .map(r => ({ value: r.model ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.imageType = imageTypeGroups
    .map(r => ({ value: r.imageType ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.stickerColour = stickerColourGroups
    .map(r => ({ value: r.stickerColour ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.assetStatus = assetStatusGroups
    .map(r => ({ value: r.status ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.clientName = clientNameGroups
    .map(r => ({ value: r.clientName ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.engineerName = engineerNameGroups
    .map(r => ({ value: r.engineerName ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.warehouseLocation = warehouseLocationGroups
    .map(r => ({ value: r.warehouseLocation ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));
  columnFilterValues.provisioningLocation = provisioningLocationGroups
    .map(r => ({ value: r.provisioningLocation ?? "(Blank)", count: r._count._all }))
    .sort((a, b) => a.value.localeCompare(b.value));

  // Cards, totals and the engineer dropdown must cover the whole filtered
  // result set — deriving them from `orders` (one page) made them page-dependent.
  const [engineerGroups, inProvisioningCount, handedOverCount, totalAssets] = await Promise.all([
    prisma.order.findMany({ where, distinct: ["engineerName"], select: { engineerName: true }, orderBy: { engineerName: "asc" } }),
    prisma.order.count({ where: { AND: [where, { status: { in: ACTIVE_PROVISIONING_STATUSES } }] } }),
    prisma.order.count({ where: { AND: [where, { status: { notIn: ACTIVE_PROVISIONING_STATUSES } }] } }),
    prisma.asset.count({ where: { order: where } }),
  ]);
  const engineers = engineerGroups.map(o => o.engineerName).filter(Boolean) as string[];

  const qcFilters = parseColumnFilters(searchParams, QC_FILTER_KEYS);
  // The QC tab is "my tasks", so the query itself is scoped to the logged-in
  // engineer and paged — previously the whole QC list was loaded and narrowed
  // down on the client.
  const qcWhere: Prisma.InventoryItemWhereInput = {
    AND: {
      OR: [{ status: "QC_PENDING" }, { qcCompletedAt: { not: null } }],
      qcEngineer: user ? user.name : "__no_user__",
      ...(qcFilters.serialNumber ? { serialNumber: { in: qcFilters.serialNumber } } : {}),
      ...(qcFilters.model ? { model: { in: qcFilters.model } } : {}),
      ...(qcFilters.employeeName ? { employeeName: { in: qcFilters.employeeName } } : {}),
      ...(qcFilters.invoicingWarehouse ? { invoicingWarehouse: { in: qcFilters.invoicingWarehouse } } : {}),
      ...(qcFilters.qcCleanResult ? { qcCleanResult: { in: qcFilters.qcCleanResult } } : {}),
      ...(qcFilters.qcPurgeResult ? { qcPurgeResult: { in: qcFilters.qcPurgeResult } } : {}),
    },
  };

  const qcTotalCount = await prisma.inventoryItem.count({ where: qcWhere });
  const qcTotalPages = Math.max(1, Math.ceil(qcTotalCount / limit));
  const safeQcPage = Math.min(page, qcTotalPages);

  const [qcPendingItems, qcSerialGroups, qcModelGroups, qcEmployeeGroups, qcWarehouseGroups, qcCleanGroups, qcPurgeGroups, qcBadgeCount] = await Promise.all([
    prisma.inventoryItem.findMany({
      where: qcWhere,
      orderBy: [{ qcRequestedAt: "desc" }, { id: "desc" }],
      skip: (safeQcPage - 1) * limit,
      take: limit,
    }),
    // Filter dropdowns must cover the whole queue, not just the visible page.
    prisma.inventoryItem.groupBy({ by: ["serialNumber"], where: qcWhere, _count: { _all: true } }),
    prisma.inventoryItem.groupBy({ by: ["model"], where: qcWhere, _count: { _all: true } }),
    prisma.inventoryItem.groupBy({ by: ["employeeName"], where: qcWhere, _count: { _all: true } }),
    prisma.inventoryItem.groupBy({ by: ["invoicingWarehouse"], where: qcWhere, _count: { _all: true } }),
    prisma.inventoryItem.groupBy({ by: ["qcCleanResult"], where: qcWhere, _count: { _all: true } }),
    prisma.inventoryItem.groupBy({ by: ["qcPurgeResult"], where: qcWhere, _count: { _all: true } }),
    user ? prisma.inventoryItem.count({ where: { qcEngineer: user.name, status: "QC_PENDING" } }) : Promise.resolve(0),
  ]);

  const qcColumnFilterValues: Record<string, { value: string; count: number }[]> = {
    serialNumber: qcSerialGroups.map(r => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    model: qcModelGroups.map(r => ({ value: r.model ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    employeeName: qcEmployeeGroups.map(r => ({ value: r.employeeName ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    invoicingWarehouse: qcWarehouseGroups.map(r => ({ value: r.invoicingWarehouse ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    qcCleanResult: qcCleanGroups.map(r => ({ value: r.qcCleanResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    qcPurgeResult: qcPurgeGroups.map(r => ({ value: r.qcPurgeResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
  };

  const serializedQc: QcItem[] = qcPendingItems.map(i => ({
    id: i.id,
    serialNumber: i.serialNumber,
    model: i.model,
    status: i.status,
    employeeName: i.employeeName,
    emailId: i.emailId,
    mobileNumber: i.mobileNumber,
    city: i.city,
    state: i.state,
    invoicingWarehouse: i.invoicingWarehouse,
    qcLocation: i.qcLocation,
    qcRequestedAt: safeISO(i.qcRequestedAt),
    qcEngineer: i.qcEngineer,
    qcAssignedAt: safeISO(i.qcAssignedAt),
    qcCleanResult: i.qcCleanResult,
    qcCleanRemarks: i.qcCleanRemarks,
    qcCleanDate: safeISO(i.qcCleanDate),
    qcCleanBy: i.qcCleanBy,
    qcPurgeResult: i.qcPurgeResult,
    qcPurgeRemarks: i.qcPurgeRemarks,
    qcPurgeDate: safeISO(i.qcPurgeDate),
    qcPurgeBy: i.qcPurgeBy,
    qcFinalResult: i.qcFinalResult,
    qcCompletedAt: safeISO(i.qcCompletedAt),
  }));

  const myQcItems = serializedQc;

  // Reverse-pickup laptops that have ever been parked with HP after a QC stage
  // failed. Sticky: a resolved case keeps showing here with its status and
  // resolution date, so the row never disappears when the case is closed. The
  // HP badge counts only the cases that are still open.
  const hpCaseWhere: Prisma.ReversePickupRequestWhereInput = { hpCaseNumber: { not: null } };
  const hpTotalCount = await prisma.reversePickupRequest.count({ where: hpCaseWhere });
  const hpPendingCount = await prisma.reversePickupRequest.count({
    where: { status: { in: HP_CASE_PENDING_STATUSES as ReversePickupStatus[] } },
  });
  const hpTotalPages = Math.max(1, Math.ceil(hpTotalCount / limit));
  const safeHpPage = Math.min(page, hpTotalPages);

  const hpRows = activeTab === "hp"
    ? await prisma.reversePickupRequest.findMany({
        where: hpCaseWhere,
        orderBy: [{ hpCaseLoggedAt: "desc" }, { id: "desc" }],
        skip: (safeHpPage - 1) * limit,
        take: limit,
      })
    : [];

  const serializedHp: HpCaseItem[] = hpRows.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    serialNumber: r.serialNumber,
    model: r.model,
    status: r.status,
    employeeName: r.employeeName,
    warehouseLocation: r.warehouseLocation,
    qcCleanResult: r.qcCleanResult,
    qcPurgeResult: r.qcPurgeResult,
    hpCaseNumber: r.hpCaseNumber ?? "",
    hpCaseLoggedAt: safeISO(r.hpCaseLoggedAt),
    hpCaseLoggedBy: r.hpCaseLoggedBy,
    hpCaseRemarks: r.hpCaseRemarks,
    hpCaseResolvedAt: safeISO(r.hpCaseResolvedAt),
    hpCaseResolvedBy: r.hpCaseResolvedBy,
    hpCaseResolvedRemarks: r.hpCaseResolvedRemarks,
  }));

  // Reverse QC — the engineer's own queue. A unit only appears here after the
  // warehouse has assigned this engineer, so both sub-tab queues are scoped to
  // the logged-in user. Hardware QC runs first (RECEIVED_AT_WAREHOUSE), then the
  // unit moves to Software QC (QC_CLEANED). Both queues are sticky, so recording
  // a stage never removes the row — a unit can show in more than one queue at a
  // time and the Status column says where it actually is.
  const rqcFilters = parseColumnFilters(searchParams, REVERSE_QC_FILTER_KEYS);
  const rqcEngineer = user ? user.name : "__no_user__";

  const hwWhere: Prisma.ReversePickupRequestWhereInput = {
    status: { in: REVERSE_QC_HARDWARE_STATUSES as ReversePickupStatus[] },
    qcEngineer: rqcEngineer,
  };
  if (rqcFilters.rqcserial) hwWhere.serialNumber = { in: rqcFilters.rqcserial };
  if (rqcFilters.rqcmodel) hwWhere.model = { in: rqcFilters.rqcmodel };
  if (rqcFilters.rqcemployee) hwWhere.employeeName = { in: rqcFilters.rqcemployee };
  if (rqcFilters.rqcwarehouse) hwWhere.warehouseLocation = { in: rqcFilters.rqcwarehouse };
  if (rqcFilters.rqcclean) hwWhere.qcCleanResult = { in: rqcFilters.rqcclean };
  if (rqcFilters.rqcpurge) hwWhere.qcPurgeResult = { in: rqcFilters.rqcpurge };

  const swWhere: Prisma.ReversePickupRequestWhereInput = {
    status: { in: REVERSE_QC_SOFTWARE_STATUSES as ReversePickupStatus[] },
    qcEngineer: rqcEngineer,
  };
  if (rqcFilters.rqcserial) swWhere.serialNumber = { in: rqcFilters.rqcserial };
  if (rqcFilters.rqcmodel) swWhere.model = { in: rqcFilters.rqcmodel };
  if (rqcFilters.rqcemployee) swWhere.employeeName = { in: rqcFilters.rqcemployee };
  if (rqcFilters.rqcwarehouse) swWhere.warehouseLocation = { in: rqcFilters.rqcwarehouse };
  if (rqcFilters.rqcclean) swWhere.qcCleanResult = { in: rqcFilters.rqcclean };
  if (rqcFilters.rqcpurge) swWhere.qcPurgeResult = { in: rqcFilters.rqcpurge };

  // Blanco queue: units the warehouse has handed over (blancoSentAt set) awaiting
  // Clear, plus units already cleared awaiting Purge. A unit only shows here after
  // the warehouse's "Send for Blanco".
  const blancoBaseWhere: Prisma.ReversePickupRequestWhereInput = {
    qcEngineer: rqcEngineer,
    OR: [
      { status: { in: REVERSE_BLANCO_CLEAR_STATUSES as ReversePickupStatus[] }, blancoSentAt: { not: null } },
      { status: { in: REVERSE_BLANCO_PURGE_STATUSES as ReversePickupStatus[] } },
    ],
  };
  const rblFilters = parseColumnFilters(searchParams, REVERSE_BLANCO_FILTER_KEYS);
  const blancoWhere: Prisma.ReversePickupRequestWhereInput = { ...blancoBaseWhere };
  if (rblFilters.rblserial) blancoWhere.serialNumber = { in: rblFilters.rblserial };
  if (rblFilters.rblmodel) blancoWhere.model = { in: rblFilters.rblmodel };
  if (rblFilters.rblemployee) blancoWhere.employeeName = { in: rblFilters.rblemployee };
  if (rblFilters.rblwarehouse) blancoWhere.warehouseLocation = { in: rblFilters.rblwarehouse };
  if (rblFilters.rblclear) blancoWhere.blancoClearResult = { in: rblFilters.rblclear };
  if (rblFilters.rblpurge) blancoWhere.blancoPurgeResult = { in: rblFilters.rblpurge };

  // Distinct values for the filter dropdowns cover this engineer's whole reverse
  // QC worklist (both stages), not just the current page.
  const rqcScopeWhere: Prisma.ReversePickupRequestWhereInput = {
    qcEngineer: rqcEngineer,
    status: { in: [...REVERSE_QC_HARDWARE_STATUSES, ...REVERSE_QC_SOFTWARE_STATUSES] as ReversePickupStatus[] },
  };

  const [
    reverseQcHardwareTotal, reverseQcSoftwareTotal,
    reverseQcHardwareRows, reverseQcSoftwareRows,
    rqcSerialGroups, rqcModelGroups, rqcEmployeeGroups,
    rqcWarehouseGroups, rqcCleanGroups, rqcPurgeGroups,
    reverseBlancoTotal, reverseBlancoRows,
    rblSerialGroups, rblModelGroups, rblEmployeeGroups,
    rblWarehouseGroups, rblClearGroups, rblPurgeGroups,
  ] = await Promise.all([
    prisma.reversePickupRequest.count({ where: hwWhere }),
    prisma.reversePickupRequest.count({ where: swWhere }),
    activeTab === "reverseqc" && rqcSubTab === "hardware"
      ? prisma.reversePickupRequest.findMany({
          where: hwWhere,
          select: {
            id: true, requestNumber: true, serialNumber: true, model: true,
            employeeName: true, status: true, warehouseLocation: true,
            qcEngineer: true, qcAssignedAt: true, qcLocation: true,
            qcCleanResult: true, qcCleanRemarks: true, qcCleanDate: true, qcCleanBy: true,
            qcPurgeResult: true, qcPurgeRemarks: true, qcPurgeDate: true, qcPurgeBy: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (rqcPage - 1) * rqcLimit,
          take: rqcLimit,
        })
      : Promise.resolve([]),
    activeTab === "reverseqc" && rqcSubTab === "software"
      ? prisma.reversePickupRequest.findMany({
          where: swWhere,
          select: {
            id: true, requestNumber: true, serialNumber: true, model: true,
            employeeName: true, status: true, warehouseLocation: true,
            qcEngineer: true, qcAssignedAt: true, qcLocation: true,
            qcCleanResult: true, qcCleanRemarks: true, qcCleanDate: true, qcCleanBy: true,
            qcPurgeResult: true, qcPurgeRemarks: true, qcPurgeDate: true, qcPurgeBy: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (rqcPage - 1) * rqcLimit,
          take: rqcLimit,
        })
      : Promise.resolve([]),
    prisma.reversePickupRequest.groupBy({ by: ["serialNumber"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["model"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["employeeName"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["warehouseLocation"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["qcCleanResult"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["qcPurgeResult"], where: rqcScopeWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.count({ where: blancoWhere }),
    activeTab === "reverseqc" && rqcSubTab === "blanco"
      ? prisma.reversePickupRequest.findMany({
          where: blancoWhere,
          select: {
            id: true, requestNumber: true, serialNumber: true, model: true,
            employeeName: true, status: true, warehouseLocation: true, qcLocation: true,
            qcEngineer: true, blancoSentAt: true,
            blancoClearResult: true, blancoClearRemarks: true, blancoClearBy: true,
            blancoPurgeResult: true, blancoPurgeRemarks: true, blancoPurgeBy: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (rqcPage - 1) * rqcLimit,
          take: rqcLimit,
        })
      : Promise.resolve([]),
    prisma.reversePickupRequest.groupBy({ by: ["serialNumber"], where: blancoBaseWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["model"], where: blancoBaseWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["employeeName"], where: blancoBaseWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["warehouseLocation"], where: blancoBaseWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["blancoClearResult"], where: blancoBaseWhere, _count: { _all: true } }),
    prisma.reversePickupRequest.groupBy({ by: ["blancoPurgeResult"], where: blancoBaseWhere, _count: { _all: true } }),
  ]);

  const reverseQcColumnFilterValues: Record<string, { value: string; count: number }[]> = {
    rqcserial: rqcSerialGroups.map(r => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rqcmodel: rqcModelGroups.map(r => ({ value: r.model ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rqcemployee: rqcEmployeeGroups.map(r => ({ value: r.employeeName ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rqcwarehouse: rqcWarehouseGroups.map(r => ({ value: r.warehouseLocation ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rqcclean: rqcCleanGroups.map(r => ({ value: r.qcCleanResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rqcpurge: rqcPurgeGroups.map(r => ({ value: r.qcPurgeResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
  };

  const reverseBlancoColumnFilterValues: Record<string, { value: string; count: number }[]> = {
    rblserial: rblSerialGroups.map(r => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rblmodel: rblModelGroups.map(r => ({ value: r.model ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rblemployee: rblEmployeeGroups.map(r => ({ value: r.employeeName ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rblwarehouse: rblWarehouseGroups.map(r => ({ value: r.warehouseLocation ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rblclear: rblClearGroups.map(r => ({ value: r.blancoClearResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
    rblpurge: rblPurgeGroups.map(r => ({ value: r.blancoPurgeResult ?? "(Blank)", count: r._count._all })).sort((a, b) => a.value.localeCompare(b.value)),
  };

  const serializedReverseQcHardware: ReverseQcItem[] = reverseQcHardwareRows.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    serialNumber: r.serialNumber,
    model: r.model,
    employeeName: r.employeeName,
    status: r.status,
    warehouseLocation: r.warehouseLocation,
    qcEngineer: r.qcEngineer,
    qcAssignedAt: safeISO(r.qcAssignedAt),
    qcCleanResult: r.qcCleanResult,
    qcCleanRemarks: r.qcCleanRemarks,
    qcCleanDate: safeISO(r.qcCleanDate),
    qcCleanBy: r.qcCleanBy,
    qcPurgeResult: r.qcPurgeResult,
    qcPurgeRemarks: r.qcPurgeRemarks,
    qcPurgeDate: safeISO(r.qcPurgeDate),
    qcPurgeBy: r.qcPurgeBy,
  }));

  const serializedReverseQcSoftware: ReverseQcItem[] = reverseQcSoftwareRows.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    serialNumber: r.serialNumber,
    model: r.model,
    employeeName: r.employeeName,
    status: r.status,
    warehouseLocation: r.warehouseLocation,
    qcEngineer: r.qcEngineer,
    qcAssignedAt: safeISO(r.qcAssignedAt),
    qcCleanResult: r.qcCleanResult,
    qcCleanRemarks: r.qcCleanRemarks,
    qcCleanDate: safeISO(r.qcCleanDate),
    qcCleanBy: r.qcCleanBy,
    qcPurgeResult: r.qcPurgeResult,
    qcPurgeRemarks: r.qcPurgeRemarks,
    qcPurgeDate: safeISO(r.qcPurgeDate),
    qcPurgeBy: r.qcPurgeBy,
  }));

  const reverseQcHardwareTotalPages = Math.max(1, Math.ceil(reverseQcHardwareTotal / rqcLimit));
  const reverseQcSoftwareTotalPages = Math.max(1, Math.ceil(reverseQcSoftwareTotal / rqcLimit));
  const safeReverseQcHardwarePage = Math.min(rqcPage, reverseQcHardwareTotalPages);
  const safeReverseQcSoftwarePage = Math.min(rqcPage, reverseQcSoftwareTotalPages);

  const serializedReverseBlanco: ReverseBlancoItem[] = reverseBlancoRows.map(r => ({
    id: r.id,
    requestNumber: r.requestNumber,
    serialNumber: r.serialNumber,
    model: r.model,
    employeeName: r.employeeName,
    status: r.status,
    warehouseLocation: r.warehouseLocation,
    qcLocation: r.qcLocation,
    qcEngineer: r.qcEngineer,
    blancoSentAt: safeISO(r.blancoSentAt),
    blancoClearResult: r.blancoClearResult,
    blancoClearRemarks: r.blancoClearRemarks,
    blancoClearBy: r.blancoClearBy,
    blancoPurgeResult: r.blancoPurgeResult,
    blancoPurgeRemarks: r.blancoPurgeRemarks,
    blancoPurgeBy: r.blancoPurgeBy,
  }));

  const reverseBlancoTotalPages = Math.max(1, Math.ceil(reverseBlancoTotal / rqcLimit));
  const safeReverseBlancoPage = Math.min(rqcPage, reverseBlancoTotalPages);

  // Badge counts: only the units still waiting at each stage. The tables stay
  // sticky, so a table can list more rows than its badge shows.
  const [reverseQcHardwarePending, reverseQcSoftwarePending, reverseBlancoPending] = await Promise.all([
    prisma.reversePickupRequest.count({
      where: { qcEngineer: rqcEngineer, status: { in: REVERSE_QC_HARDWARE_PENDING_STATUSES as ReversePickupStatus[] } },
    }),
    prisma.reversePickupRequest.count({
      where: { qcEngineer: rqcEngineer, status: { in: REVERSE_QC_SOFTWARE_PENDING_STATUSES as ReversePickupStatus[] } },
    }),
    prisma.reversePickupRequest.count({
      where: {
        qcEngineer: rqcEngineer,
        OR: [
          { status: "QC_COMPLETED", blancoSentAt: { not: null } },
          { status: "BLANCO_CLEARED" },
        ],
      },
    }),
  ]);

  // Split orders into: active (needs provisioning work), handed over to logistics,
  // and later stages (packing, dispatch, delivery, RTO, etc). All stay visible.
  const activeOrders = orders.filter(o => ACTIVE_PROVISIONING_STATUSES.includes(o.status));
  const handedOverOrders = orders.filter(o => HANDED_OVER_STATUSES.includes(o.status));
  const laterOrders = orders.filter(o =>
    !ACTIVE_PROVISIONING_STATUSES.includes(o.status) && !HANDED_OVER_STATUSES.includes(o.status)
  );

  // Group data by engineer for sections
  const sections: { label: string; orders: typeof orders }[] = [];

  const unassignedOrders = activeOrders.filter(o => !o.engineerName);
  if (unassignedOrders.length > 0) {
    sections.push({ label: "Unassigned", orders: unassignedOrders });
  }

  for (const eng of engineers) {
    const engOrders = activeOrders.filter(o => o.engineerName === eng);
    if (engOrders.length > 0) {
      sections.push({ label: eng, orders: engOrders });
    }
  }

  const visibleSections = selectedEngineer
    ? sections.filter(s => s.label === selectedEngineer)
    : sections;

  const handedOverVisible = selectedEngineer
    ? handedOverOrders.filter(o => o.engineerName === selectedEngineer)
    : handedOverOrders;

  const laterVisible = selectedEngineer
    ? laterOrders.filter(o => o.engineerName === selectedEngineer)
    : laterOrders;

  function engineerUrl(engineer: string) {
    const p = new URLSearchParams();
    if (search) p.set("search", search);
    if (selectedId) p.set("selected", selectedId);
    if (page > 1) p.set("page", String(page));
    if (limit !== 25) p.set("limit", String(limit));
    if (engineer) p.set("engineer", engineer);
    const qs = p.toString();
    return `/dashboard/provisioning${qs ? `?${qs}` : ""}`;
  }

  const btnBase = "px-4 py-2 rounded-lg text-sm font-semibold transition-all border";
  const btnActive = "bg-primary text-primary-foreground border-primary shadow-sm";
  const btnInactive = "bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground";

  return (
    <div className="max-w-7xl mx-auto space-y-8">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Provisioning Module</h1>
          <p className="text-muted-foreground mt-2">
            Track OS installation and hardware quality checks.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/dashboard/provisioning/import"
            className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-semibold text-foreground shadow-sm transition-all hover:bg-accent active:translate-y-press"
          >
            <Upload className="size-4" />
            Import
          </Link>
          <ProvisioningExportButton />
        </div>
      </div>

      <ProvisioningTabs
        qcCount={qcBadgeCount}
        hpCount={hpPendingCount}
        reverseQcCount={reverseQcHardwarePending + reverseQcSoftwarePending + reverseBlancoPending}
      />

      {activeTab === "reverseqc" && (
        <ReverseQcSubTabs
          hardwareCount={reverseQcHardwarePending}
          softwareCount={reverseQcSoftwarePending}
          blancoCount={reverseBlancoPending}
        />
      )}

      {activeTab === "reverseqc" ? (
        <div className="space-y-4">
          {rqcSubTab === "hardware" ? (
            <>
              <ReverseQcTable
                items={serializedReverseQcHardware}
                subTab="hardware"
                totalCount={reverseQcHardwareTotal}
                columnFilterValues={reverseQcColumnFilterValues}
                canManage={canManage}
              />
              {reverseQcHardwareTotal > 0 && (
                <PaginationBar
                  basePath="/dashboard/provisioning"
                  currentPage={safeReverseQcHardwarePage}
                  totalPages={reverseQcHardwareTotalPages}
                  totalCount={reverseQcHardwareTotal}
                  limit={rqcLimit}
                  pageParam="rqcpage"
                  limitParam="rqclimit"
                />
              )}
            </>
          ) : rqcSubTab === "software" ? (
            <>
              <ReverseQcTable
                items={serializedReverseQcSoftware}
                subTab="software"
                totalCount={reverseQcSoftwareTotal}
                columnFilterValues={reverseQcColumnFilterValues}
                canManage={canManage}
              />
              {reverseQcSoftwareTotal > 0 && (
                <PaginationBar
                  basePath="/dashboard/provisioning"
                  currentPage={safeReverseQcSoftwarePage}
                  totalPages={reverseQcSoftwareTotalPages}
                  totalCount={reverseQcSoftwareTotal}
                  limit={rqcLimit}
                  pageParam="rqcpage"
                  limitParam="rqclimit"
                />
              )}
            </>
          ) : (
            <>
              <ReverseBlancoTable
                items={serializedReverseBlanco}
                totalCount={reverseBlancoTotal}
                columnFilterValues={reverseBlancoColumnFilterValues}
                canManage={canManage}
              />
              {reverseBlancoTotal > 0 && (
                <PaginationBar
                  basePath="/dashboard/provisioning"
                  currentPage={safeReverseBlancoPage}
                  totalPages={reverseBlancoTotalPages}
                  totalCount={reverseBlancoTotal}
                  limit={rqcLimit}
                  pageParam="rqcpage"
                  limitParam="rqclimit"
                />
              )}
            </>
          )}
        </div>
      ) : activeTab === "qc" ? (
        <>
          <QcWorkTable items={myQcItems} totalCount={qcTotalCount} columnFilterValues={qcColumnFilterValues} />
          {qcTotalCount > 0 && (
            <PaginationBar basePath="/dashboard/provisioning" currentPage={safeQcPage} totalPages={qcTotalPages} totalCount={qcTotalCount} limit={limit} />
          )}
        </>
      ) : activeTab === "hp" ? (
        <>
          <HpCasesTable items={serializedHp} />
          {hpTotalCount > 0 && (
            <PaginationBar basePath="/dashboard/provisioning" currentPage={safeHpPage} totalPages={hpTotalPages} totalCount={hpTotalCount} limit={limit} />
          )}
        </>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
              <div className="p-3 rounded-lg bg-yellow-100">
                <Clock className="size-5 text-yellow-600" />
              </div>
              <div>
                <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">In Provisioning</p>
                <p className="text-2xl font-bold text-primary mt-1">{inProvisioningCount}</p>
              </div>
            </div>
            <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
              <div className="p-3 rounded-lg bg-green-100">
                <CheckCircle className="size-5 text-green-600" />
              </div>
              <div>
                <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">Handed Over</p>
                <p className="text-2xl font-bold text-primary mt-1">{handedOverCount}</p>
              </div>
            </div>
            <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
              <div className="p-3 rounded-lg bg-purple-100">
                <Wrench className="size-5 text-purple-600" />
              </div>
              <div>
                <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">Total Assets</p>
                <p className="text-2xl font-bold text-primary mt-1">{totalAssets}</p>
              </div>
            </div>
          </div>

          {sections.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={engineerUrl("")}
                className={`${btnBase} ${!selectedEngineer ? btnActive : btnInactive}`}
              >
                All ({sections.length})
              </Link>
              {sections.map(s => (
                <Link
                  key={s.label}
                  href={engineerUrl(s.label)}
                  className={`${btnBase} ${selectedEngineer === s.label ? btnActive : btnInactive}`}
                >
                  <User className="inline size-3.5 mr-1" />
                  {s.label}
                  <span className="ml-1.5 text-xs opacity-70">({s.orders.reduce((sum, o) => sum + o.assets.length, 0)})</span>
                </Link>
              ))}
            </div>
          )}

          {visibleSections.length === 0 && handedOverVisible.length === 0 && laterVisible.length === 0 ? (
            <div className="p-8 rounded-xl glass text-center text-muted-foreground">
              {selectedEngineer
                ? `No orders found for "${selectedEngineer}".`
                : "No orders ready for provisioning. Allocate inventory in the Warehouse module first."}
            </div>
          ) : (
            visibleSections.map((section) => (
              <section key={section.label} className="space-y-3">
                <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
                  <User className={`size-5 ${section.label === "Unassigned" ? "text-muted-foreground" : "text-blue-600"}`} />
                  {section.label}
                  <span className="text-sm font-normal text-muted-foreground">
                    — {section.orders.length} order(s), {section.orders.reduce((s, o) => s + o.assets.length, 0)} asset(s)
                  </span>
                </h2>
                <ProvisioningTable
                  orders={section.orders}
                  canManage={canManage}
                  engineers={engineers}
                  selectedId={selectedId}
                  columnFilterValues={columnFilterValues}
                />
              </section>
            ))
          )}

          {handedOverVisible.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
                <CheckCircle className="size-5 text-green-600" />
                Handed Over to Logistics
                <span className="text-sm font-normal text-muted-foreground">
                  — {handedOverVisible.length} order(s), {handedOverVisible.reduce((s, o) => s + o.assets.length, 0)} asset(s)
                </span>
              </h2>
              <ProvisioningTable
                orders={handedOverVisible}
                canManage={canManage}
                engineers={engineers}
                selectedId={selectedId}
                columnFilterValues={columnFilterValues}
              />
            </section>
          )}

          {laterVisible.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
                <Wrench className="size-5 text-purple-600" />
                Further Stages
                <span className="text-sm font-normal text-muted-foreground">
                  — {laterVisible.length} order(s), {laterVisible.reduce((s, o) => s + o.assets.length, 0)} asset(s)
                </span>
              </h2>
              <ProvisioningTable
                orders={laterVisible}
                canManage={canManage}
                engineers={engineers}
                selectedId={selectedId}
                columnFilterValues={columnFilterValues}
              />
            </section>
          )}

          <PaginationBar basePath="/dashboard/provisioning" currentPage={safePage} totalPages={totalPages} totalCount={totalCount} limit={limit} />
        </>
      )}
    </div>
  );
}
