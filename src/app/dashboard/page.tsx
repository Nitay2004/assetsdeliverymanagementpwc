import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canViewModule, type ModuleId } from "@/lib/permissions";
import { redirect } from "next/navigation";
import {
  Package,
  Truck,
  Clock,
  CheckCircle,
  Laptop,
  ShieldCheck,
  ArrowRight,
  Layers,
  AlertTriangle,
  Users,
  Target,
  XCircle,
  Warehouse,
  ClipboardCheck,
} from "lucide-react";
import type { InventoryStatus } from "@prisma/client";
import Link from "next/link";
import { OrderPipeline } from "@/components/dashboard/order-pipeline";
import { RecentActivity } from "@/components/dashboard/recent-activity";
import { TotalStockCard } from "@/components/dashboard/total-stock-card";
import { DateRangePicker } from "@/components/dashboard/date-range-picker";
import { OrderStatCard } from "@/components/dashboard/order-stat-card";
import { ReverseStatCard } from "@/components/dashboard/reverse-stat-card";
import { CancelledReverseStatCard } from "@/components/dashboard/cancelled-reverse-stat-card";
import { InventorySlaStatCard } from "@/components/dashboard/inventory-sla-stat-card";
import { DashboardInventoryCards } from "@/components/dashboard/dashboard-inventory-cards";
import { DEPLOYED_STATUSES } from "@/lib/inventory-status";
import { ORDER_STATUSES, ORDER_STATUS_LABELS, ORDER_STATUS_COLORS } from "@/lib/order-status";
import {
  getForwardPipelineCounts,
} from "@/lib/dashboard-pipeline";
import { dashboardCreatedAt } from "@/lib/dashboard-date-range";
import {
  REVERSE_ALL_STATUSES,
  REVERSE_PICKUPS_DONE_STATUSES,
  REVERSE_IN_TRANSIT_STATUSES,
  REVERSE_RECEIVED_STATUSES,
  REVERSE_QC_STATUSES,
} from "@/lib/dashboard-reverse";

const STATUS_CONFIG = Object.fromEntries(
  ORDER_STATUSES.map(status => [status, { label: ORDER_STATUS_LABELS[status], color: ORDER_STATUS_COLORS[status] }])
) as Record<string, { label: string; color: string }>;

function timeAgo(date: Date): string {
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export default async function DashboardPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getSession();
  if (!user) redirect("/");
  const isPwc = user.role === "PWC";
  const canView = (moduleId: ModuleId) => canViewModule(user.permissions, user.role, moduleId);
  const canViewInventory = canView("inventory");
  const canViewWarehouse = canView("warehouse");
  const canViewReverse = canView("reverse-pickup");
  const canForward = canViewWarehouse || canView("provisioning") || canView("finance") || canView("logistics");
  const canViewActivity = canViewWarehouse || canViewInventory;
  const searchParams = await props.searchParams;

  // Validate the date range before it reaches Prisma. Bad values such as
  // `?from=abc` used to become an Invalid Date and crash the page.
  const createdAt = dashboardCreatedAt({
    from: typeof searchParams.from === "string" ? searchParams.from : undefined,
    to: typeof searchParams.to === "string" ? searchParams.to : undefined,
  });
  const orderWhere = createdAt ? { createdAt } : undefined;
  const inventoryWhere = createdAt ? { createdAt } : undefined;
  const reverseWhere = createdAt ? { createdAt } : undefined;

  // Forward-flow cards are computed by one shared helper so the numbers and the
  // corresponding table modals always describe the same physical units.
  const pipelinePromise = getForwardPipelineCounts(createdAt);

  // Fetch all data in parallel — aggregate counts in the DB, no unbounded row loads.
  const [pipeline, inventoryStatuses, slaMetCount, totalAssets, warrantyPendingCount, stockByWarehouseRows, statusWarehouseRows, recentOrders, recentInventory, reversePickupStatuses, reverseSlaMetCount, reverseRemarkCancelCount] = await Promise.all([
    pipelinePromise,
    prisma.inventoryItem.groupBy({
      by: ["status"],
      where: inventoryWhere,
      _count: { _all: true },
    }),
    prisma.inventoryItem.count({
      where: { ...(inventoryWhere ?? {}), slaStatus: { equals: "met", mode: "insensitive" } },
    }),
    prisma.asset.count({ where: { order: orderWhere } }),
    prisma.inventoryItem.count({
      where: { ...(inventoryWhere ?? {}), status: { in: DEPLOYED_STATUSES }, warrantyPeriod: null },
    }),
    prisma.inventoryItem.groupBy({
      by: ["invoicingWarehouse"],
      where: inventoryWhere,
      _count: { _all: true },
    }),
    prisma.inventoryItem.groupBy({
      by: ["status", "invoicingWarehouse"],
      where: {
        ...(inventoryWhere ?? {}),
        status: { in: ["PROVISION_PENDING", "ASSET_RETURN_TO_WAREHOUSE"] },
      },
      _count: { _all: true },
    }),
    prisma.order.findMany({
      where: orderWhere,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 5,
    }),
    prisma.inventoryItem.findMany({
      where: { ...(inventoryWhere ?? {}), status: { in: DEPLOYED_STATUSES } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 5,
    }),
    prisma.reversePickupRequest.groupBy({
      by: ["status"],
      where: reverseWhere,
      _count: { _all: true },
    }),
    prisma.reversePickupRequest.count({
      where: { ...(reverseWhere ?? {}), sla: { equals: "met", mode: "insensitive" } },
    }),
    prisma.reversePickupRequest.count({
      where: {
        ...(reverseWhere ?? {}),
        status: { not: "PICKUP_CANCELLED" },
        remark: { contains: "cancel", mode: "insensitive" },
      },
    }),
  ]);

  const inventoryCounts = new Map(inventoryStatuses.map(r => [r.status, r._count._all]));
  const inventoryStatusCount = (s: InventoryStatus) => inventoryCounts.get(s) ?? 0;

  const {
    inWarehouseAllocation: pendingAllocationCount,
    inProvisioning: inProvisioningCount,
    packedAndLabelled: packedAndLabelledCount,
    inTransit: inTransitCount,
    delivered: deliveredCount,
    rto: rtoCount,
    pendingMaterialization,
    pipelineData,
    totalOrders,
    inventoryCounts: forwardInventoryCounts,
  } = pipeline;

  // Order-only halves, shown on the card subtitle next to the inventory half so
  // it is obvious that each combined number comes from both sources.
  const pendingAllocationOrders = pipeline.statusCounts.ORDER_PLACED;
  const transitOrders = pipeline.statusCounts.DISPATCHED;
  const deliveredOrders = pipeline.statusCounts.DELIVERED + pipeline.statusCounts.DELIVERY_CONFIRMED;
  const rtoOrders =
    pipeline.statusCounts.RTO +
    pipeline.statusCounts.RTO_DC_REQUESTED +
    pipeline.statusCounts.RTO_DC_GENERATED +
    pipeline.statusCounts.RTO_EWAY_BILL_REQUESTED +
    pipeline.statusCounts.RTO_EWAY_BILL_GENERATED +
    pipeline.statusCounts.RTO_IN_TRANSIT +
    pipeline.statusCounts.RTO_DELIVERED_TO_WAREHOUSE;
  const inventoryTotal =
    forwardInventoryCounts.warehouse +
    forwardInventoryCounts.inTransit +
    forwardInventoryCounts.delivered +
    forwardInventoryCounts.rto;

  const sourceBreakdown = (orders: number, inventory: number) =>
    `${orders} order${orders !== 1 ? "s" : ""} + ${inventory} inventory`;

  const totalInventory = inventoryStatuses.reduce((sum, r) => sum + r._count._all, 0);
  const newStock = inventoryStatusCount("PROVISION_PENDING");
  const availableStock = inventoryStatusCount("ASSET_RETURN_TO_WAREHOUSE");
  const allocatedStock = inventoryStatusCount("SHIPPED_TO_USER") + inventoryStatusCount("ASSET_REDEPLOYED");

  // Reverse Shipment stats
  const reverseStatusMap = new Map(reversePickupStatuses.map(r => [r.status, r._count._all]));
  const reverseStatusCount = (...statuses: string[]) =>
    statuses.reduce((sum, s) => sum + (reverseStatusMap.get(s as never) ?? 0), 0);
  const reversePickupCount = Array.from(reverseStatusMap.values()).reduce((sum, c) => sum + c, 0);
  const reversePickupsDone = reverseStatusCount(...REVERSE_PICKUPS_DONE_STATUSES);
  const reversePickupsCancelled = reverseStatusCount("PICKUP_CANCELLED") + reverseRemarkCancelCount;
  const reverseInTransit = reverseStatusCount(...REVERSE_IN_TRANSIT_STATUSES);
  const reverseReceivedInWh = reverseStatusCount(...REVERSE_RECEIVED_STATUSES);
  const reverseAlignQc = reverseStatusCount(...REVERSE_QC_STATUSES);
  const reverseSlaMet = reverseSlaMetCount;

  // Group inventory items by invoicing warehouse
  const warehouseMap = new Map<string, number>();
  let unallocatedCount = 0;
  for (const row of stockByWarehouseRows) {
    const wh = (row.invoicingWarehouse ?? "").trim();
    if (wh) {
      warehouseMap.set(wh, (warehouseMap.get(wh) || 0) + row._count._all);
    } else {
      unallocatedCount += row._count._all;
    }
  }

  const stockByWarehouse = Array.from(warehouseMap.entries())
    .sort((a, b) => b[1] - a[1]);

  // Warehouse breakdown for the two "available stock" inventory cards.
  function warehouseBreakdown(status: InventoryStatus) {
    const map = new Map<string, number>();
    let noWarehouse = 0;
    for (const row of statusWarehouseRows) {
      if (row.status !== status) continue;
      const wh = (row.invoicingWarehouse ?? "").trim();
      if (wh) map.set(wh, (map.get(wh) || 0) + row._count._all);
      else noWarehouse += row._count._all;
    }
    return {
      breakdown: Array.from(map.entries()).sort((a, b) => b[1] - a[1]) as [string, number][],
      noWarehouse,
    };
  }

  const newStockByWarehouse = warehouseBreakdown("PROVISION_PENDING");
  const availableByWarehouse = warehouseBreakdown("ASSET_RETURN_TO_WAREHOUSE");

  // Recent activity — only surface rows from modules the signed-in user can open.
  const activities = [
    ...(canViewWarehouse
      ? recentOrders.map((o) => ({
          id: `order-${o.id}`,
          message: `Order for ${o.clientName} → ${o.deliveryLocation} (${STATUS_CONFIG[o.status]?.label ?? o.status})`,
          time: timeAgo(o.updatedAt),
          module: "Orders",
          // There is no `?selected=` handler on the warehouse list; the order detail
          // page is the route that actually opens the clicked order.
          href: `/dashboard/warehouse/${o.id}`,
        }))
      : []),
    ...(canViewInventory
      ? recentInventory.map((i) => ({
          id: `inv-${i.id}`,
          message: `${i.model} (${i.serialNumber}) assigned`,
          time: timeAgo(i.updatedAt),
          module: "Inventory",
          href: `/dashboard/inventory?selected=${i.id}`,
        }))
      : []),
  ]
    .sort((a, b) => {
      // Sort by most recent
      const parseTime = (t: string) => {
        if (t === "just now") return 0;
        const num = parseInt(t);
        if (t.includes("m")) return num;
        if (t.includes("h")) return num * 60;
        return num * 1440;
      };
      return parseTime(a.time) - parseTime(b.time);
    })
    .slice(0, 8);

  // Quick-links for modules — never show a module (or its counts) to a user who
  // cannot view that module.
  const modules: Array<{ label: string; href: string; icon: React.ReactNode; count: number; desc: string; module: ModuleId }> = [
    { label: "Inventory", href: "/dashboard/inventory", icon: <Package className="size-4" />, count: totalInventory, desc: "Total items", module: "inventory" },
    { label: "Assigned Assets", href: "/dashboard/assigned-assets", icon: <Users className="size-4" />, count: allocatedStock, desc: "Allocated to users", module: "assigned-assets" },
    { label: "Warehouse", href: "/dashboard/warehouse", icon: <Layers className="size-4" />, count: pendingAllocationCount, desc: "Pending allocation", module: "warehouse" },
    { label: "Provisioning", href: "/dashboard/provisioning", icon: <Laptop className="size-4" />, count: pipeline.statusCounts.ALLOCATED + pipeline.statusCounts.IN_PROVISIONING, desc: "In progress", module: "provisioning" },
    { label: "Finance", href: "/dashboard/finance", icon: <CheckCircle className="size-4" />, count: pipeline.statusCounts.IN_PROVISIONING + pipeline.statusCounts.DC_GENERATED + pipeline.statusCounts.INVOICED, desc: "Pending finance", module: "finance" },
    { label: "Logistics", href: "/dashboard/logistics", icon: <Truck className="size-4" />, count: pipeline.statusCounts.DC_GENERATED + pipeline.statusCounts.PACKED_AND_LABELLED + pipeline.statusCounts.DISPATCHED, desc: "In logistics", module: "logistics" },
    { label: "Warranty", href: "/dashboard/warranty", icon: <ShieldCheck className="size-4" />, count: warrantyPendingCount, desc: "Needs warranty", module: "warranty" },
  ];

  return (
    <div className="max-w-7xl mx-auto space-y-8">
      {/* Welcome header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">
            Welcome back{user?.name ? `, ${user.name}` : ""}
          </h1>
          <p className="text-muted-foreground mt-1">
            Here&apos;s an overview of your asset delivery pipeline.
          </p>
        </div>
        <DateRangePicker />
      </div>

      {/* Inventory Section */}
      {canViewInventory && (
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-4">Inventory</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <TotalStockCard totalInventory={totalInventory} stockByWarehouse={stockByWarehouse} unallocatedCount={unallocatedCount} href="/dashboard/inventory" />
          <DashboardInventoryCards
            newStock={newStock}
            newStockByWarehouse={newStockByWarehouse.breakdown}
            newStockNoWarehouse={newStockByWarehouse.noWarehouse}
            availableStock={availableStock}
            availableByWarehouse={availableByWarehouse.breakdown}
            availableNoWarehouse={availableByWarehouse.noWarehouse}
            totalInventory={totalInventory}
            allocatedStock={allocatedStock}
            totalAssets={totalAssets}
          />
        </div>
      </div>
      )}

      {/* Forward Shipment Section */}
      {canForward && (
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h2 className="text-lg font-semibold text-foreground">Forward Shipment</h2>
          {pendingMaterialization > 0 && (
            <span className="text-xs text-amber-700 bg-amber-50 px-2.5 py-1 rounded-full">
              {pendingMaterialization.toLocaleString()} Excel assets pending sync — sync to create orders
            </span>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <OrderStatCard
          icon={<Clock className="size-5 text-yellow-600" />}
          iconBg="bg-yellow-100"
          label="In Warehouse Allocation"
          value={pendingAllocationCount}
          subtitle={sourceBreakdown(pendingAllocationOrders, forwardInventoryCounts.warehouse)}
          modalTitle="Pending Allocation Orders"
          modalIcon={<Clock className="size-5 text-yellow-600" />}
          modalIconBg="bg-yellow-100"
          statuses={["ORDER_PLACED"]}
          inventoryStage="warehouse"
        />
        <OrderStatCard
          icon={<Clock className="size-5 text-purple-600" />}
          iconBg="bg-purple-100"
          label="In Provisioning"
          value={inProvisioningCount}
          subtitle="Awaiting OS install"
          modalTitle="In Provisioning Orders"
          modalIcon={<Clock className="size-5 text-purple-600" />}
          modalIconBg="bg-purple-100"
          statuses={["ALLOCATED", "IN_PROVISIONING"]}
        />
        <OrderStatCard
          icon={<Package className="size-5 text-violet-600" />}
          iconBg="bg-violet-100"
          label="Packed & Labelled"
          value={packedAndLabelledCount}
          subtitle="Ready for dispatch"
          modalTitle="Packed & Labelled Orders"
          modalIcon={<Package className="size-5 text-violet-600" />}
          modalIconBg="bg-violet-100"
          statuses={["PACKED_AND_LABELLED"]}
        />
        <OrderStatCard
          icon={<Truck className="size-5 text-orange-600" />}
          iconBg="bg-orange-100"
          label="In Transit"
          value={inTransitCount}
          subtitle={sourceBreakdown(transitOrders, forwardInventoryCounts.inTransit)}
          modalTitle="In Transit Orders"
          modalIcon={<Truck className="size-5 text-orange-600" />}
          modalIconBg="bg-orange-100"
          statuses={["DISPATCHED"]}
          inventoryStage="in-transit"
        />
        <OrderStatCard
          icon={<CheckCircle className="size-5 text-green-600" />}
          iconBg="bg-green-100"
          label="Delivered"
          value={deliveredCount}
          subtitle={sourceBreakdown(deliveredOrders, forwardInventoryCounts.delivered)}
          modalTitle="Delivered Orders"
          modalIcon={<CheckCircle className="size-5 text-green-600" />}
          modalIconBg="bg-green-100"
          statuses={["DELIVERED", "DELIVERY_CONFIRMED"]}
          inventoryStage="delivered"
        />
        <OrderStatCard
          icon={<AlertTriangle className="size-5 text-red-500" />}
          iconBg="bg-red-50"
          label="RTO"
          value={rtoCount}
          subtitle={sourceBreakdown(rtoOrders, forwardInventoryCounts.rto)}
          modalTitle="RTO Orders"
          modalIcon={<AlertTriangle className="size-5 text-red-500" />}
          modalIconBg="bg-red-50"
          statuses={["RTO", "RTO_DC_REQUESTED", "RTO_DC_GENERATED", "RTO_EWAY_BILL_REQUESTED", "RTO_EWAY_BILL_GENERATED", "RTO_IN_TRANSIT", "RTO_DELIVERED_TO_WAREHOUSE"]}
          inventoryStage="rto"
        />
        {!isPwc && (
          <InventorySlaStatCard
            icon={<CheckCircle className="size-5 text-green-600" />}
            iconBg="bg-green-50"
            label="SLA Met"
            value={slaMetCount}
            subtitle="Within TAT"
            modalTitle="SLA Met Items"
            modalIcon={<CheckCircle className="size-5 text-green-600" />}
            modalIconBg="bg-green-50"
            slaValue="MET"
          />
        )}
        </div>
      </div>
      )}

      {/* Reverse Shipment Section */}
      {canViewReverse && (
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-4">Reverse Shipment</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <ReverseStatCard
            icon={<Target className="size-5 text-blue-600" />}
            iconBg="bg-blue-50"
            label="Total Request"
            value={reversePickupCount}
            subtitle="All reverse requests"
            modalTitle="All Reverse Requests"
            modalIcon={<Target className="size-5 text-blue-600" />}
            modalIconBg="bg-blue-50"
            statuses={REVERSE_ALL_STATUSES}
          />
          <ReverseStatCard
            icon={<CheckCircle className="size-5 text-green-600" />}
            iconBg="bg-green-50"
            label="Pick-ups Done"
            value={reversePickupsDone}
            subtitle="Successfully picked"
            modalTitle="Pick-ups Done"
            modalIcon={<CheckCircle className="size-5 text-green-600" />}
            modalIconBg="bg-green-50"
            statuses={REVERSE_PICKUPS_DONE_STATUSES}
          />
          <CancelledReverseStatCard
            icon={<XCircle className="size-5 text-red-500" />}
            iconBg="bg-red-50"
            label="Pick-ups Cancelled"
            value={reversePickupsCancelled}
            subtitle="Cancelled requests"
            modalTitle="Cancelled Pick-ups"
            modalIcon={<XCircle className="size-5 text-red-500" />}
            modalIconBg="bg-red-50"
          />
          <ReverseStatCard
            icon={<Truck className="size-5 text-cyan-600" />}
            iconBg="bg-cyan-50"
            label="In-Transit"
            value={reverseInTransit}
            subtitle="On the way to warehouse"
            modalTitle="In-Transit Requests"
            modalIcon={<Truck className="size-5 text-cyan-600" />}
            modalIconBg="bg-cyan-50"
            statuses={REVERSE_IN_TRANSIT_STATUSES}
          />
          <ReverseStatCard
            icon={<Warehouse className="size-5 text-emerald-600" />}
            iconBg="bg-emerald-50"
            label="Received in Warehouse"
            value={reverseReceivedInWh}
            subtitle="Reached warehouse"
            modalTitle="Received in Warehouse"
            modalIcon={<Warehouse className="size-5 text-emerald-600" />}
            modalIconBg="bg-emerald-50"
            statuses={REVERSE_RECEIVED_STATUSES}
          />
          <ReverseStatCard
            icon={<ClipboardCheck className="size-5 text-violet-600" />}
            iconBg="bg-violet-50"
            label="Align for QC & Blancco"
            value={reverseAlignQc}
            subtitle="Ready for QC process"
            modalTitle="Align for QC & Blancco"
            modalIcon={<ClipboardCheck className="size-5 text-violet-600" />}
            modalIconBg="bg-violet-50"
            statuses={REVERSE_QC_STATUSES}
          />
          {!isPwc && (
            <ReverseStatCard
              icon={<CheckCircle className="size-5 text-green-600" />}
              iconBg="bg-green-50"
              label="SLA Met"
              value={reverseSlaMet}
              subtitle="Within TAT"
              modalTitle="SLA Met Requests"
              modalIcon={<CheckCircle className="size-5 text-green-600" />}
              modalIconBg="bg-green-50"
              statuses={REVERSE_ALL_STATUSES}
              slaValue="met"
            />
          )}
        </div>
      </div>
      )}

      {/* Pipeline + Activity */}
      {(canForward || canViewActivity) && (
      <div className="grid gap-6 lg:grid-cols-5">
        {/* Order Pipeline */}
        {canForward && (
        <div className={`${canViewActivity ? "lg:col-span-3" : "lg:col-span-5"} rounded-xl glass shadow-sm overflow-hidden`}>
          <div className="px-6 py-4 border-b border-black/5">
            <h2 className="text-lg font-semibold text-foreground">Order Pipeline</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Orders + Excel inventory across delivery stages</p>
          </div>
          <div className="p-6">
            {pipelineData.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">No pipeline data to display.</p>
            ) : (
              <OrderPipeline data={pipelineData} total={totalOrders + inventoryTotal} />
            )}
          </div>
        </div>
        )}

        {/* Recent Activity */}
        {canViewActivity && (
        <div className="lg:col-span-2 rounded-xl glass shadow-sm overflow-hidden">
          <div className="px-6 py-4 border-b border-black/5">
            <h2 className="text-lg font-semibold text-foreground">Recent Activity</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Latest updates across modules</p>
          </div>
          <div className="max-h-[340px] overflow-y-auto">
            <RecentActivity activities={activities} />
          </div>
        </div>
        )}
      </div>
      )}

      {/* Module quick-links */}
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-4">Quick Access</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {modules.filter((mod) => canView(mod.module)).map((mod) => (
            <Link
              key={mod.href}
              href={mod.href}
              className="group flex items-center gap-4 p-4 rounded-xl glass shadow-sm hover:shadow-md transition-all duration-300"
            >
              <div className="p-2.5 rounded-lg bg-primary/10 text-primary group-hover:bg-primary group-hover:text-primary-foreground transition-colors duration-300">
                {mod.icon}
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-sm text-foreground">{mod.label}</p>
                <p className="text-xs text-muted-foreground">{mod.count} {mod.desc}</p>
              </div>
              <ArrowRight className="size-4 text-muted-foreground group-hover:text-primary group-hover:translate-x-1 transition-all duration-300" />
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
