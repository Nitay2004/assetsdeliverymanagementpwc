"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Trash2, Send, ClipboardCheck } from "lucide-react";
import { deleteInventoryItem, sendToWarehouse, getInventoryItem } from "@/app/actions/inventory";
import { useToast } from "@/hooks/use-toast";
import { useAlert } from "@/hooks/use-alert";
import { InventoryDetailDrawer } from "./inventory-detail-drawer";
import { SendToQcModal } from "./send-to-qc-modal";
import { DataTableFilter, filterRows, UrlDataTableFilter } from "@/components/shared/data-table-filter";
import { useColumnFilters, ColumnFilterHeader, type ColumnFilterConfig, type ColumnFilterValue } from "@/components/shared/column-filter";
import { isDeployedStatus, inventoryStatusLabel, inventoryStatusStyle } from "@/lib/inventory-status";
import { isCurrentlyDeliveredToUser } from "@/lib/inventory-delivery";

// An asset can enter the warehouse pipeline when it is in stock (returned to the
// warehouse) or deployed but not yet delivered. A delivered asset must come back
// through Reverse Pickup first, which records the pickup and warehouse receipt.
const isSendable = (item: InventoryItem) =>
  (item.status === "ASSET_RETURN_TO_WAREHOUSE" || isDeployedStatus(item.status)) &&
  !isCurrentlyDeliveredToUser(item);

const INVENTORY_COLUMNS: ColumnFilterConfig<InventoryItem>[] = [
  { key: "serialNumber", getValue: r => r.serialNumber },
  { key: "model", getValue: r => r.model },
  { key: "status", getValue: r => r.status },
  { key: "invoicingWarehouse", getValue: r => r.invoicingWarehouse },
  { key: "employeeName", getValue: r => r.employeeName },
  { key: "trackingStatus", getValue: r => r.trackingStatus },
];

interface LatestAssignment {
  employeeName: string | null;
  emailId: string | null;
  purpose: string | null;
  requestDate: string | null;
  mobileNumber: string | null;
}

interface InventoryItem {
  id: string;
  serialNumber: string;
  model: string;
  specs: string | null;
  status: string;
  partner: string | null;
  sr: number | null;
  entity: string | null;
  userBaseLocation: string | null;
  imageType: string | null;
  purpose: string | null;
  requestDate: string | null;
  count: number | null;
  employeeName: string | null;
  emailId: string | null;
  shippingAddress: string | null;
  landMark: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  mobileNumber: string | null;
  pwcRemarks: string | null;
  laptopMake: string | null;
  laptopModel: string | null;
  invoiceProductDescription: string | null;
  description: string | null;
  emailReceivedHour: string | null;
  cutOffStatus: string | null;
  slaStartDate: string | null;
  slaState: string | null;
  zone: string | null;
  tier: string | null;
  odaLocation: string | null;
  tat: string | null;
  deliveryTatDays: number | null;
  deliveryTatDate: string | null;
  expectedDeliveryDate: string | null;
  actualDeliveryDate: string | null;
  slaStatus: string | null;
  laptopAcceptanceDate: string | null;
  invoicedQuantity: number | null;
  warrantyPeriod: string | null;
  warrantyEndPeriod: string | null;
  customerInstructionDoc: string | null;
  adaptorAdded: string | null;
  accessoryHeadsetMouse: string | null;
  stickerColour: string | null;
  deliveryDate: string | null;
  dc: string | null;
  vendor: string | null;
  deliveredLocation: string | null;
  docketNumber: string | null;
  trackingStatus: string | null;
  trackingSubStatus: string | null;
  latestTrackingStatus: string | null;
  latestDeliveryDate: string | null;
  latestOrderStatus: string | null;
  podDocumentUrl: string | null;
  podAttemptedAt: string | Date | null;
  pickupDate: string | null;
  returnPickupDate: string | null;
  assetReceivedDate: string | null;
  alternatePhoneNumber: string | null;
  processStatus: string | null;
  machineWs1Status: string | null;
  serialNoInWs1: string | null;
  dateOfWs1Update: string | null;
  servicesStartDate: string | null;
  invoicingWarehouse: string | null;
  boxSerialNo: string | null;
  checkField: string | null;
  remark: string | null;
  dcNumber: string | null;
  date: string | null;
  csvStatus: string | null;
  _latestAssignment: LatestAssignment | null;
}

function statusColor(value: string): string {
  const v = value.toLowerCase();
  if (v.includes("delivered") || v.includes("confirmed") || v.includes("received")) return "bg-green-100 text-green-700";
  if (v.includes("dispatched") || v.includes("invoiced") || v.includes("payment")) return "bg-emerald-100 text-emerald-700";
  if (v.includes("allocated")) return "bg-blue-100 text-blue-700";
  if (v.includes("provisioning") || v.includes("dc generated") || v.includes("packed") || v.includes("labelled")) return "bg-indigo-100 text-indigo-700";
  if (v.includes("docket") || v.includes("eway")) return "bg-cyan-100 text-cyan-700";
  if (v.includes("placed") || v.includes("pending")) return "bg-yellow-100 text-yellow-700";
  if (v.includes("order")) return "bg-amber-100 text-amber-700";
  return "bg-slate-100 text-slate-700";
}

export function InventoryTable({ items, isAdmin, selectedId, totalCount, currentPage, pageSize, columnFilterValues }: { items: InventoryItem[]; isAdmin?: boolean; selectedId?: string; totalCount: number; currentPage: number; pageSize: number; columnFilterValues?: Record<string, ColumnFilterValue[]> }) {
  const router = useRouter();
  const [selectedItem, setSelectedItem] = useState<InventoryItem | null>(null);

  const { filteredRows: columnFiltered, distinctValues, filters, applyColumn, clearColumn } = useColumnFilters(INVENTORY_COLUMNS, items, { distinctValues: columnFilterValues });
  
  // Selection state for bulk operations
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isSending, setIsSending] = useState(false);
  const [qcItem, setQcItem] = useState<InventoryItem | null>(null);

  // Auto-open drawer when selectedId is set (from search)
  useEffect(() => {
    if (!selectedId) return;
    const match = items.find(i => i.id === selectedId);
    if (match) {
      setSelectedItem(match);
      cleanupUrl();
      return;
    }
    // Item not on current page — fetch from server
    getInventoryItem(selectedId).then(item => { if (item) { setSelectedItem(item as unknown as InventoryItem); cleanupUrl(); } });
    function cleanupUrl() {
      const url = new URL(window.location.href);
      url.searchParams.delete("selected");
      window.history.replaceState({}, "", url.pathname);
    }
  }, [selectedId, items]);

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.min(currentPage, totalPages);

  function goToPage(page: number, size = pageSize) {
    // Keep search + column filters when paging; replacing the whole query string
    // used to clear them and show unfiltered rows.
    const params = new URLSearchParams(window.location.search);
    params.set("page", String(page));
    params.set("limit", String(size));
    router.push(`/dashboard/inventory?${params.toString()}`);
  }

  const { toast } = useToast();
  const { showAlert } = useAlert();

  async function handleDelete(e: React.MouseEvent, id: string) {
    e.stopPropagation();
    const ok = await showAlert({
      title: "Delete item?",
      description: "This action cannot be undone.",
      confirmLabel: "Delete",
      cancelLabel: "Cancel",
    });
    if (!ok) return;
    try {
      await deleteInventoryItem(id);
      toast({ title: "Deleted", description: "Item removed successfully.", variant: "success" });
      if (selectedItem?.id === id) setSelectedItem(null);
      // Remove from selection if deleted
      setSelectedIds(prev => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      router.refresh();
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "error" });
    }
  }

  async function handleSendToWarehouse(ids: string[]) {
    if (ids.length === 0) return;
    const ok = await showAlert({
      title: `Send to Warehouse?`,
      description: `This will create a dispatch order for ${ids.length} item(s) and move them into the warehouse pipeline.`,
      confirmLabel: "Send",
      cancelLabel: "Cancel",
    });
    if (!ok) return;

    setIsSending(true);
    try {
      await sendToWarehouse(ids);
      toast({ title: "Success", description: "Items sent to warehouse pipeline.", variant: "success" });
      setSelectedIds(new Set()); // clear selection
      router.push("/dashboard/warehouse");
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to send to warehouse", variant: "error" });
    } finally {
      setIsSending(false);
    }
  }

  const toggleSelectAll = () => {
    const sendableOnPage = items.filter(isSendable).map(i => i.id);
    if (sendableOnPage.length === 0) return;
    
    const allSelected = sendableOnPage.every(id => selectedIds.has(id));
    
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        sendableOnPage.forEach(id => next.delete(id));
      } else {
        sendableOnPage.forEach(id => next.add(id));
      }
      return next;
    });
  };

  const toggleSelect = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const sendableItemsOnPage = items.filter(isSendable);
  const allSendableOnPageSelected = sendableItemsOnPage.length > 0 &&
    sendableItemsOnPage.every(i => selectedIds.has(i.id));

  const filteredItems = columnFiltered;

  return (
    <div className="relative">
      {/* Bulk action bar */}
      {selectedIds.size > 0 && (
        <div className="bg-primary text-primary-foreground px-4 py-3 flex items-center justify-between rounded-t-xl sticky top-0 z-10 shadow-md transition-all animate-fade-in-up">
          <span className="font-semibold text-sm">{selectedIds.size} item(s) selected</span>
          <button
            disabled={isSending}
            onClick={() => handleSendToWarehouse(Array.from(selectedIds))}
            className="flex items-center gap-2 bg-primary-foreground text-primary px-3 py-1.5 rounded-lg text-sm font-bold shadow-sm hover:bg-white/90 active:scale-95 transition-all disabled:opacity-50"
          >
            <Send className="size-4" />
            {isSending ? "Sending..." : "Send to Warehouse"}
          </button>
        </div>
      )}

      <div className="p-4 border-b bg-background">
        <UrlDataTableFilter placeholder="Search by serial no, model, employee, warehouse, tracking status..." />
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="text-xs text-muted-foreground uppercase bg-muted/40 border-b">
            <tr>
              <th className="px-4 py-4 w-12 text-center">
                <input 
                  type="checkbox" 
                  className="accent-primary size-4 rounded cursor-pointer"
                  checked={allSendableOnPageSelected}
                  onChange={toggleSelectAll}
                  disabled={sendableItemsOnPage.length === 0}
                  title="Select all available on this page"
                />
              </th>
              <ColumnFilterHeader
                label="Serial Number"
                values={distinctValues.serialNumber ?? []}
                selected={Array.from(filters["serialNumber"] ?? [])}
                onApply={(v) => applyColumn("serialNumber", v)}
              />
              <ColumnFilterHeader
                label="Model"
                values={distinctValues.model ?? []}
                selected={Array.from(filters["model"] ?? [])}
                onApply={(v) => applyColumn("model", v)}
              />
              <ColumnFilterHeader
                label="Status"
                values={distinctValues.status ?? []}
                selected={Array.from(filters["status"] ?? [])}
                onApply={(v) => applyColumn("status", v)}
              />
              <ColumnFilterHeader
                label="Warehouse Location"
                values={distinctValues.invoicingWarehouse ?? []}
                selected={Array.from(filters["invoicingWarehouse"] ?? [])}
                onApply={(v) => applyColumn("invoicingWarehouse", v)}
              />
              <ColumnFilterHeader
                label="Employee Name"
                values={distinctValues.employeeName ?? []}
                selected={Array.from(filters["employeeName"] ?? [])}
                onApply={(v) => applyColumn("employeeName", v)}
              />
              <ColumnFilterHeader
                label="Tracking Status"
                values={distinctValues.trackingStatus ?? []}
                selected={Array.from(filters["trackingStatus"] ?? [])}
                onApply={(v) => applyColumn("trackingStatus", v)}
              />
              <th className="px-4 py-4 font-semibold text-muted-foreground">Delivery TAT Date</th>
              <th className="px-4 py-4 font-semibold text-muted-foreground">Return Pickup Date</th>
              <th className="px-4 py-4 font-semibold text-muted-foreground">Asset Received in Warehouse</th>
              <th className="px-4 py-4 font-semibold text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {filteredItems.length === 0 ? (
              <tr>
                <td colSpan={11} className="px-6 py-8 text-center text-muted-foreground">
                  No inventory found.
                </td>
              </tr>
            ) : (
              filteredItems.map(item => {
                const canSend = isSendable(item);
                const isSelected = selectedIds.has(item.id);

                return (
                <tr
                  key={item.id}
                  onClick={() => setSelectedItem(item)}
                  className={`transition-colors cursor-pointer ${
                    isSelected ? "bg-primary/5" : "hover:bg-muted/10"
                  }`}
                >
                  <td className="px-4 py-4 text-center" onClick={(e) => e.stopPropagation()}>
                    {canSend && (
                      <input 
                        type="checkbox"
                        className="accent-primary size-4 rounded cursor-pointer"
                        checked={isSelected}
                        onChange={(e) => toggleSelect(e as any, item.id)}
                      />
                    )}
                  </td>
                  <td className="px-4 py-4 font-medium whitespace-nowrap">{item.serialNumber}</td>
                  <td className="px-4 py-4 whitespace-nowrap">{item.model}</td>
                  <td className="px-4 py-4 whitespace-nowrap">
                    <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${inventoryStatusStyle(item.status)}`}>
                      {inventoryStatusLabel(item.status)}
                    </span>
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap text-muted-foreground">
                    {item.invoicingWarehouse || "—"}
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap">{item.employeeName || "—"}</td>
                  <td className="px-4 py-4 whitespace-nowrap">
                    {item.trackingStatus ? (
                      <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${
                        statusColor(item.trackingStatus)
                      }`}>
                        {item.trackingStatus}
                      </span>
                    ) : "—"}
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap text-muted-foreground">
                    {item.deliveryTatDate ? new Date(item.deliveryTatDate).toLocaleDateString("en-IN") : "—"}
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap text-muted-foreground">
                    {item.returnPickupDate ? new Date(item.returnPickupDate).toLocaleDateString("en-IN") : "—"}
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap text-muted-foreground">
                    {item.assetReceivedDate ? new Date(item.assetReceivedDate).toLocaleDateString("en-IN") : "—"}
                  </td>
                  <td className="px-4 py-4 whitespace-nowrap text-right">
                    <div className="flex items-center justify-end gap-2" onClick={(e) => e.stopPropagation()}>
                      {item.status === "ASSET_RETURN_TO_WAREHOUSE" && (
                        <button
                          onClick={() => setQcItem(item)}
                          className="flex items-center gap-1.5 rounded-md bg-amber-50 text-amber-700 px-2.5 py-1 text-xs font-semibold hover:bg-amber-100 transition-colors"
                          title="Fill user details and send for QC"
                        >
                          <ClipboardCheck className="size-3.5" />
                          QC
                        </button>
                      )}
                      {canSend && (
                        <button
                          onClick={() => handleSendToWarehouse([item.id])}
                          disabled={isSending}
                          className="flex items-center gap-1.5 rounded-md bg-primary/10 text-primary px-2.5 py-1 text-xs font-semibold hover:bg-primary/20 transition-colors disabled:opacity-50"
                          title="Send strictly this item to Warehouse"
                        >
                          <Send className="size-3.5" />
                          Send
                        </button>
                      )}
                      {isAdmin && (
                        <button
                          onClick={(e) => handleDelete(e, item.id)}
                          className="flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground hover:text-destructive hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                          title="Delete Item"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })
          )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between px-6 py-4 border-t bg-muted/10">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Rows per page:</span>
          <select
            value={pageSize}
            onChange={(e) => { goToPage(1, Number(e.target.value)); }}
            className="rounded-md border bg-background px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          >
            {[10, 25, 50, 100].map(n => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <span>
            {totalCount === 0 ? "0 items" : `${(safePage - 1) * pageSize + 1}–${Math.min(safePage * pageSize, totalCount)} of ${totalCount}`}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => goToPage(safePage - 1)}
            disabled={safePage <= 1}
            className="flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronLeft className="size-4" />
          </button>
          <span className="px-3 text-sm text-muted-foreground">
            Page {safePage} of {totalPages}
          </span>
          <button
            onClick={() => goToPage(safePage + 1)}
            disabled={safePage >= totalPages}
            className="flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      {selectedItem && (
        <InventoryDetailDrawer
          item={selectedItem}
          isAdmin={!!isAdmin}
          onClose={() => setSelectedItem(null)}
        />
      )}

      <SendToQcModal
        open={!!qcItem}
        onClose={() => setQcItem(null)}
        item={qcItem}
      />
    </div>
  );
}
