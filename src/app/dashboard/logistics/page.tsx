import { prisma } from "@/lib/prisma";
import { toIsoOrNull } from "@/lib/date-only";
import { requirePageAccess } from "@/lib/page-access";
import { redirect } from "next/navigation";
import { Package, Truck, ClipboardList, FileText, Hash, Laptop } from "lucide-react";
import { LogisticsTable } from "@/components/logistics/logistics-table";
import { ReversePickupPipelineSection } from "@/components/logistics/reverse-pickup-pipeline-section";
import { LogisticsExportButton } from "@/components/logistics/logistics-export-button";
import { PodExportButton } from "@/components/logistics/pod-export-button";
import { InventorySyncButton } from "@/components/logistics/inventory-sync-button";
import { DELIVERED_INVENTORY_WHERE } from "@/lib/inventory-order-materialize";
import { getWarehouses } from "@/app/actions/dc";
import { PaginationBar } from "@/components/shared/pagination-bar";
import { ForwardReverseTabs } from "@/components/shared/forward-reverse-tabs";
import { getCorrectOrderPage } from "@/lib/order-page";
import { parseColumnFilters, blankTokenConditions, collectBlankTokenConditions, andFilterConditions } from "@/lib/column-filters";
import { FORWARD_LOGISTICS_STATUSES } from "@/lib/order-status";
import type { Prisma, OrderStatus, ReversePickupStatus } from "@prisma/client";

// Logistics owns the order from the DC request (provisioning's handover)
// onwards and keeps it through docket, dispatch, delivery and RTO â€” see
// FORWARD_LOGISTICS_STATUSES.
const STATUS_FILTER = FORWARD_LOGISTICS_STATUSES;
const LOGISTICS_FILTER_KEYS = ["clientName", "dcNumber", "deliveryLocation", "totalQuantity", "serialNumber", "dockets", "ewayBill", "status"];
// The reverse pipeline is a single queue, so it owns one set of filter params.
const PIPELINE_FILTER_KEYS = ["aserial", "amodel", "aemployee", "acity", "astatus"];

// Every status a reverse request passes through from the moment it is raised
// until logistics hands it off for inspection. Finance steps in for the DC and
// E-Way bill in between, and the row stays here while it waits on them.
const RP_PIPELINE_STATUSES: ReversePickupStatus[] = [
  "REQUESTED", "PENDING", "PWC_CONFIRMATION_AWAITED", "GATEPASS_PENDING", "ALIGN_FOR_PICKUP", "ON_HOLD",
  "PARTNER_ASSIGNED",
  "DC_REQUESTED", "DC_GENERATED",
  "EWAY_BILL_REQUESTED", "EWAY_BILL_GENERATED",
  "DOCKET_REQUESTED", "DOCKET_ASSIGNED",
];
// The badge counts only what actually needs logistics to act, so a row waiting
// on Finance is not reported as pending work.
const RP_ACTIONABLE_STATUSES: ReversePickupStatus[] = [
  "REQUESTED", "PENDING", "PWC_CONFIRMATION_AWAITED", "GATEPASS_PENDING", "ALIGN_FOR_PICKUP", "ON_HOLD",
  "PARTNER_ASSIGNED", "DC_GENERATED", "EWAY_BILL_GENERATED", "DOCKET_REQUESTED",
];

export default async function LogisticsPage(props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const searchParams = await props.searchParams;
  const page = Math.max(1, parseInt(typeof searchParams.page === "string" ? searchParams.page : "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(typeof searchParams.limit === "string" ? searchParams.limit : "10", 10) || 10));
  // The reverse queues share this route with the forward table, so they page on
  // their own params: moving one table never moves the other.
  const rpage = Math.max(1, parseInt(typeof searchParams.rpage === "string" ? searchParams.rpage : "1", 10) || 1);
  const rlimit = Math.min(100, Math.max(1, parseInt(typeof searchParams.rlimit === "string" ? searchParams.rlimit : "10", 10) || 10));
  const selectedId = typeof searchParams.selected === "string" ? searchParams.selected : undefined;
  const search = typeof searchParams.search === "string" ? searchParams.search.trim() : "";
  const user = await requirePageAccess("logistics");
  const canManage = !!(user && (user.role === "ADMIN" || user.role === "LOGISTICS"));
  const canSyncInventory = !!(
    user &&
    ["nitay@ditserv.com", "manvi.chauhan@ditserv.com"].includes(user.email.toLowerCase())
  );
  const activeTab = searchParams.tab === "reverse" ? "reverse" : "forward";

  if (selectedId) {
    const correctPage = await getCorrectOrderPage(selectedId, STATUS_FILTER, limit);
    if (correctPage && correctPage !== page) {
      redirect(`/dashboard/logistics?page=${correctPage}&limit=${limit}&selected=${selectedId}`);
    }
  }

  const baseWhere: Prisma.OrderWhereInput = { status: { in: STATUS_FILTER } };
  const where: Prisma.OrderWhereInput = search ? {
    ...baseWhere,
    OR: [
      { clientName: { contains: search, mode: "insensitive" as const } },
      { deliveryLocation: { contains: search, mode: "insensitive" as const } },
      { dcNumber: { contains: search, mode: "insensitive" as const } },
      { assets: { some: { inventoryItem: { serialNumber: { contains: search, mode: "insensitive" as const } } } } },
      { dockets: { some: { docketNumber: { contains: search, mode: "insensitive" as const } } } },
      { dockets: { some: { ewayBillNumber: { contains: search, mode: "insensitive" as const } } } },
    ],
  } : baseWhere;

  const columnFilters = parseColumnFilters(searchParams, LOGISTICS_FILTER_KEYS);
  const assetFilters: Prisma.AssetWhereInput[] = [];
  if (columnFilters.serialNumber) assetFilters.push({ inventoryItem: { serialNumber: { in: columnFilters.serialNumber } } });
  const docketFilters: Prisma.DocketWhereInput[] = [];
  if (columnFilters.dockets) docketFilters.push({ OR: blankTokenConditions("docketNumber", columnFilters.dockets) });
  if (columnFilters.ewayBill) docketFilters.push({ OR: blankTokenConditions("ewayBillNumber", columnFilters.ewayBill) });
  if (assetFilters.length) where.assets = { some: { AND: assetFilters } };
  if (docketFilters.length) where.dockets = { some: { AND: docketFilters } };
  if (columnFilters.clientName) where.clientName = { in: columnFilters.clientName };
  if (columnFilters.deliveryLocation) where.deliveryLocation = { in: columnFilters.deliveryLocation };
  if (columnFilters.status) where.status = { in: columnFilters.status as OrderStatus[] };
  if (columnFilters.totalQuantity) where.totalQuantity = { in: columnFilters.totalQuantity.map(Number) };
  andFilterConditions(where, collectBlankTokenConditions(columnFilters, { dcNumber: "dcNumber" }));

  const [totalCount, rawOrders]: [number, any[]] = activeTab === "forward"
    ? await Promise.all([
        prisma.order.count({ where }),
        prisma.order.findMany({
          where,
          include: {
            dockets: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] },
            assets: {
              select: {
                id: true,
                inventoryItem: { select: { id: true, serialNumber: true } },
              },
            },
            deliveryChallans: {
              orderBy: [{ createdAt: "desc" }, { id: "asc" }],
              take: 1,
              select: { id: true, dcNumber: true },
            },
            rtoRecords: {
              select: {
                id: true,
                warehouseId: true,
                receivedBy: true,
                rtoDocketNumber: true,
                rtoDate: true,
              },
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (page - 1) * limit,
          take: limit,
        }),
      ])
    : [0, []];

  const serialized = rawOrders.map(o => ({
    ...o,
    // The table only needs the challan id/number. Sending the whole row would
    // leak Prisma Decimal fields (cgst/sgst/taxableValue...) across the RSC
    // boundary, which React rejects before the component even renders.
    deliveryChallans: o.deliveryChallans.map((dc: any) => ({
      id: dc.id,
      dcNumber: dc.dcNumber,
    })),
  }));

  const [clientNameGroups, dcNumberGroups, deliveryLocationGroups, totalQuantityGroups, statusGroups, serialNumberGroups, docketGroups, ewayBillGroups] = activeTab === "forward"
    ? await Promise.all([
        prisma.order.groupBy({ by: ["clientName"], where, _count: { _all: true } }),
        prisma.order.groupBy({ by: ["dcNumber"], where, _count: { _all: true } }),
        prisma.order.groupBy({ by: ["deliveryLocation"], where, _count: { _all: true } }),
        prisma.order.groupBy({ by: ["totalQuantity"], where, _count: { _all: true } }),
        prisma.order.groupBy({ by: ["status"], where, _count: { _all: true } }),
        prisma.inventoryItem.groupBy({
          by: ["serialNumber"],
          where: { assets: { some: { order: where } } },
          _count: { _all: true },
        }),
        prisma.docket.groupBy({
          by: ["docketNumber", "courierName"],
          where: { order: where },
          _count: { _all: true },
        }),
        prisma.docket.groupBy({
          by: ["ewayBillNumber"],
          where: { order: where },
          _count: { _all: true },
        }),
      ])
    : [[], [], [], [], [], [], [], []] as any;

  const columnFilterValues: Record<string, { value: string; count: number }[]> = {};
  columnFilterValues.clientName = clientNameGroups
    .map((r: any) => ({ value: r.clientName ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));
  columnFilterValues.dcNumber = dcNumberGroups
    .map((r: any) => ({ value: r.dcNumber ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));
  columnFilterValues.deliveryLocation = deliveryLocationGroups
    .map((r: any) => ({ value: r.deliveryLocation ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));
  columnFilterValues.totalQuantity = totalQuantityGroups
    .map((r: any) => ({ value: r.totalQuantity == null || String(r.totalQuantity).trim() === "" ? "(Blank)" : String(r.totalQuantity), count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));
  columnFilterValues.status = statusGroups
    .map((r: any) => ({ value: r.status ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));
  columnFilterValues.serialNumber = serialNumberGroups
    .map((r: any) => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));

  const docketMap = new Map<string, number>();
  for (const r of docketGroups) {
    const token = r.docketNumber
      ? `${r.docketNumber}${r.courierName ? ` Â· ${r.courierName}` : ""}`
      : "(Blank)";
    docketMap.set(token, (docketMap.get(token) ?? 0) + r._count._all);
  }
  columnFilterValues.dockets = [...docketMap.entries()]
    .map(([value, count]: any) => ({ value, count }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));

  columnFilterValues.ewayBill = ewayBillGroups
    .map((r: any) => ({ value: r.ewayBillNumber ?? "(Blank)", count: r._count._all }))
    .sort((a: any, b: any) => a.value.localeCompare(b.value));

  // Stat cards must cover the whole filtered result set â€” computing them from
  // `rawOrders` (one page) made the numbers depend on which page you were on.
  const [needsDocket, awaitingFinance, readyToPack, inTransit, pendingInventorySync] = await Promise.all([
    prisma.order.count({ where: { AND: [where, { status: "DOCKET_REQUESTED" }] } }),
    prisma.order.count({ where: { AND: [where, { status: { in: ["DOCKET_ASSIGNED", "DC_REQUESTED", "EWAY_BILL_REQUESTED", "RTO_DC_REQUESTED", "RTO_EWAY_BILL_REQUESTED"] } }] } }),
    prisma.order.count({ where: { AND: [where, { status: { in: ["DC_GENERATED", "EWAY_BILL_GENERATED", "RTO_DC_GENERATED", "RTO_EWAY_BILL_GENERATED"] } }] } }),
    // In Transit: forward shipments dispatched and RTO shipments in transit.
    prisma.order.count({ where: { AND: [where, { status: { in: ["DISPATCHED", "RTO_IN_TRANSIT"] } }] } }),
    // Delivered assets are counted from Inventory, not from orders: bulk Excel
    // imports never created an order, so the order table alone undercounts them.
    canSyncInventory ? prisma.inventoryItem.count({ where: DELIVERED_INVENTORY_WHERE }) : Promise.resolve(0),
  ]);

  const warehouses = activeTab === "forward" ? await getWarehouses() : [];

  // The reverse tab is one queue that walks a request from partner alignment all
  // the way to docket assignment; Finance steps in for the DC and E-Way bill in
  // between, and the row stays put while it waits on them.
  const rpBaseWhere: Prisma.ReversePickupRequestWhereInput = {
    status: { in: RP_PIPELINE_STATUSES },
  };

  // The badge counts the whole queue; filters only narrow what is listed.
  // (pipelineCount is fetched below only when reverse tab is active.)

  const pipelineColumnFilters = parseColumnFilters(searchParams, PIPELINE_FILTER_KEYS);
  const pipelineSearch = typeof searchParams.asearch === "string" ? searchParams.asearch.trim() : "";

  const rpWhere: Prisma.ReversePickupRequestWhereInput = { ...rpBaseWhere };
  if (pipelineSearch) {
    rpWhere.OR = [
      { requestNumber: { contains: pipelineSearch, mode: "insensitive" } },
      { serialNumber: { contains: pipelineSearch, mode: "insensitive" } },
      { model: { contains: pipelineSearch, mode: "insensitive" } },
      { employeeName: { contains: pipelineSearch, mode: "insensitive" } },
      { city: { contains: pipelineSearch, mode: "insensitive" } },
    ];
  }
  if (pipelineColumnFilters.aserial) rpWhere.serialNumber = { in: pipelineColumnFilters.aserial };
  if (pipelineColumnFilters.amodel) rpWhere.model = { in: pipelineColumnFilters.amodel };
  if (pipelineColumnFilters.aemployee) rpWhere.employeeName = { in: pipelineColumnFilters.aemployee };
  if (pipelineColumnFilters.acity) rpWhere.city = { in: pipelineColumnFilters.acity };
  if (pipelineColumnFilters.astatus) rpWhere.status = { in: pipelineColumnFilters.astatus as ReversePickupStatus[] };

  let reverseTotalCount = 0;
  let reverseTotalPages = 1;
  let safeRPage = rpage;
  let pipelineCount = 0;
  let rpRequests: Awaited<ReturnType<typeof prisma.reversePickupRequest.findMany>> = [];
  const reverseColumnFilterValues: Record<string, { value: string; count: number }[]> = {};

  if (activeTab === "reverse") {
    pipelineCount = await prisma.reversePickupRequest.count({ where: rpBaseWhere });
    reverseTotalCount = await prisma.reversePickupRequest.count({ where: rpWhere });
    reverseTotalPages = Math.max(1, Math.ceil(reverseTotalCount / rlimit));
    safeRPage = Math.min(rpage, reverseTotalPages);

    const [rpRows, aSerial, aModel, aEmployee, aCity, aStatus] = await Promise.all([
      prisma.reversePickupRequest.findMany({
        where: rpWhere,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (safeRPage - 1) * rlimit,
        take: rlimit,
      }),
      prisma.reversePickupRequest.groupBy({ by: ["serialNumber"], where: rpWhere, _count: { _all: true } }),
      prisma.reversePickupRequest.groupBy({ by: ["model"], where: rpWhere, _count: { _all: true } }),
      prisma.reversePickupRequest.groupBy({ by: ["employeeName"], where: rpWhere, _count: { _all: true } }),
      prisma.reversePickupRequest.groupBy({ by: ["city"], where: rpWhere, _count: { _all: true } }),
      prisma.reversePickupRequest.groupBy({ by: ["status"], where: rpWhere, _count: { _all: true } }),
    ]);
    rpRequests = rpRows;
    reverseColumnFilterValues.aserial = aSerial.map((r: any) => ({ value: r.serialNumber ?? "(Blank)", count: r._count._all })).sort((a: any, b: any) => a.value.localeCompare(b.value));
    reverseColumnFilterValues.amodel = aModel.map((r: any) => ({ value: r.model ?? "(Blank)", count: r._count._all })).sort((a: any, b: any) => a.value.localeCompare(b.value));
    reverseColumnFilterValues.aemployee = aEmployee.map((r: any) => ({ value: r.employeeName ?? "(Blank)", count: r._count._all })).sort((a: any, b: any) => a.value.localeCompare(b.value));
    reverseColumnFilterValues.acity = aCity.map((r: any) => ({ value: r.city ?? "(Blank)", count: r._count._all })).sort((a: any, b: any) => a.value.localeCompare(b.value));
    reverseColumnFilterValues.astatus = aStatus.map((r: any) => ({ value: r.status ?? "(Blank)", count: r._count._all })).sort((a: any, b: any) => a.value.localeCompare(b.value));
  }

  // Every reverse row exposes the same shape, so the date serialization lives in
  // one place instead of drifting between near-identical maps.
  const serializedRp = rpRequests.map((r) => ({
    ...r,
    requestDateHp: toIsoOrNull(r.requestDateHp),
    lastWorkingDay: toIsoOrNull(r.lastWorkingDay),
    inspectionDate: toIsoOrNull(r.inspectionDate),
    pickupDate: toIsoOrNull(r.pickupDate),
    receivedDate: toIsoOrNull(r.receivedDate),
    qcDate: toIsoOrNull(r.qcDate),
    blanccoDate: toIsoOrNull(r.blanccoDate),
    blancoCertificateDate: toIsoOrNull(r.blancoCertificateDate),
    eta: toIsoOrNull(r.eta),
    futureDatePickup: toIsoOrNull(r.futureDatePickup),
    slaStartDate: toIsoOrNull(r.slaStartDate),
    expectedPickupDate: toIsoOrNull(r.expectedPickupDate),
    actualDeliveryPodDate: toIsoOrNull(r.actualDeliveryPodDate),
    laptopAcceptanceDate: toIsoOrNull(r.laptopAcceptanceDate),
    etaForUnitReceived: toIsoOrNull(r.etaForUnitReceived),
    createdAt: toIsoOrNull(r.createdAt) ?? "",
    updatedAt: toIsoOrNull(r.updatedAt) ?? "",
  }));

  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  const safePage = Math.min(page, totalPages);
  // The top-level Reverse badge counts what still needs logistics to act, so a
  // row waiting on Finance does not inflate it.
  const reversePending = await prisma.reversePickupRequest.count({
    where: { status: { in: RP_ACTIONABLE_STATUSES } },
  });

  return (
    <div className="max-w-6xl mx-auto space-y-8">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Logistics Module</h1>
          <p className="text-muted-foreground mt-2">
            Request DC, assign dockets, pack, label, and manage E-Way bills.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canSyncInventory && pendingInventorySync > 0 && (
            <InventorySyncButton pendingCount={pendingInventorySync} />
          )}
          <PodExportButton />
          <LogisticsExportButton />
        </div>
      </div>

      <ForwardReverseTabs reverseCount={reversePending} />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-4">
        <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
          <div className="p-3 rounded-lg bg-blue-100">
            <Hash className="size-5 text-blue-600" />
          </div>
          <div>
            <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">Needs Docket</p>
            <p className="text-2xl font-bold text-primary mt-1">{needsDocket}</p>
          </div>
        </div>
        <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
          <div className="p-3 rounded-lg bg-indigo-100">
            <FileText className="size-5 text-indigo-600" />
          </div>
          <div>
            <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">Awaiting Finance</p>
            <p className="text-2xl font-bold text-primary mt-1">{awaitingFinance}</p>
          </div>
        </div>
        <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
          <div className="p-3 rounded-lg bg-yellow-100">
            <Package className="size-5 text-yellow-600" />
          </div>
          <div>
            <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">Ready to Pack</p>
            <p className="text-2xl font-bold text-primary mt-1">{readyToPack}</p>
          </div>
        </div>
        <div className="p-5 rounded-xl glass shadow-sm flex items-center gap-4">
          <div className="p-3 rounded-lg bg-orange-100">
            <Truck className="size-5 text-orange-600" />
          </div>
          <div>
            <p className="text-xs uppercase font-semibold text-muted-foreground tracking-wider">In Transit</p>
            <p className="text-2xl font-bold text-primary mt-1">{inTransit}</p>
          </div>
        </div>
      </div>

      {activeTab === "forward" ? (
        <>
          <LogisticsTable orders={serialized} canManage={canManage} warehouses={warehouses} selectedId={selectedId} columnFilterValues={columnFilterValues} />

          <PaginationBar basePath="/dashboard/logistics" currentPage={safePage} totalPages={totalPages} totalCount={totalCount} limit={limit} />
        </>
      ) : (
        <div className="space-y-4">
          {pipelineCount > 0 ? (
            <>
              <ReversePickupPipelineSection requests={serializedRp} canManage={canManage} totalPending={pipelineCount} columnFilterValues={reverseColumnFilterValues} />
              <PaginationBar basePath="/dashboard/logistics" currentPage={safeRPage} totalPages={reverseTotalPages} totalCount={reverseTotalCount} limit={rlimit} pageParam="rpage" limitParam="rlimit" />
            </>
          ) : (
            <div className="p-8 rounded-xl glass text-center text-muted-foreground">
              No reverse pickup requests pending.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
