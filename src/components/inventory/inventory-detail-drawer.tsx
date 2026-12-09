"use client";

import { useState, useEffect, useRef } from "react";
import { X, Pencil, RotateCcw, ArrowRight, History, User, ChevronDown, ChevronRight, FileText } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useToast } from "@/hooks/use-toast";
import { useAlert } from "@/hooks/use-alert";
import { fields, toFieldName } from "@/lib/inventory-form-config";
import { returnItemToStock, reassignItem, cancelItemAssignment, getAssignmentHistory, getReversePickupHistory, getInventoryItem, getDistinctFieldValues, addDropdownOption, deleteDropdownOption, seedDropdownOptions } from "@/app/actions/inventory";
import { ManageableDropdown } from "@/components/inventory/manageable-dropdown";
import { PincodeInput } from "@/components/shared/pincode-input";
import { calculateCutoff } from "@/lib/cutoff-utils";
import { calculateZone, calculateTier, calculateTatDays, calculateExpectedDeliveryDate } from "@/lib/location-utils";
import { calculateSlaStatus } from "@/lib/sla-utils";
import { isDeployedStatus, inventoryStatusLabel, inventoryStatusStyle } from "@/lib/inventory-status";
import { isCurrentlyDeliveredToUser, reversePickupRequiredMessage } from "@/lib/inventory-delivery";

interface InventoryItem {
  id: string;
  podDocumentUrl?: string | null;
  podAttemptedAt?: string | Date | null;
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
  latestTrackingStatus?: string | null;
  latestDeliveryDate?: string | null;
  latestOrderStatus?: string | null;
  pickupDate: string | null;
  returnPickupDate?: string | null;
  assetReceivedDate?: string | null;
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
}

// Only genuine ISO date strings ("2026-10-15", "2026-10-15T…") are formatted as
// dates. Anything else must be shown verbatim — `new Date("8")` / `new Date("122001")`
// happily parse to 2001-08-01 / 122001-01-01, which used to turn short values like
// Tier, TAT, Docket Number, DC and Pin Code into bogus dates.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (v instanceof Date) return v.toLocaleDateString("en-CA");
  if (typeof v === "string" && ISO_DATE_RE.test(v.trim())) {
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d.toLocaleDateString("en-CA");
  }
  return String(v);
}

function getValue(item: InventoryItem, fieldName: string): string {
  const key = fieldName as keyof InventoryItem;
  return formatValue(item[key]);
}

interface HistoryRecord {
  id: string;
  employeeName: string | null;
  emailId: string | null;
  mobileNumber: string | null;
  alternatePhoneNumber: string | null;
  shippingAddress: string | null;
  landMark: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  purpose: string | null;
  requestDate: string | null;
  userBaseLocation: string | null;
  imageType: string | null;
  count: number | null;
  pwcRemarks: string | null;
  trackingStatus: string | null;
  trackingSubStatus: string | null;
  dcNumber: string | null;
  docketNumber: string | null;
  deliveryDate: string | null;
  assignedAt: string;
}

interface ReverseHistoryRecord {
  id: string;
  requestNumber: string;
  status: string;
  statusLabel: string;
  displayStatus: string | null;
  employeeName: string | null;
  emailId: string | null;
  mobileNumber: string | null;
  alternatePhoneNumber: string | null;
  serialNumber: string;
  model: string;
  entity: string | null;
  imageType: string | null;
  accessories: string | null;
  reason: string | null;
  pickupAddress: string;
  landmark: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  warehouseLocation: string | null;
  courierName: string | null;
  docketNumber: string | null;
  pickupDate: string | null;
  receivedDate: string | null;
  receivedBy: string | null;
  inspectionDate: string | null;
  inspectionRemarks: string | null;
  qcResult: string | null;
  qcRemarks: string | null;
  qcDate: string | null;
  finalDisposition: string | null;
  podDocumentUrl: string | null;
  dcNo: string | null;
  eWayBillNo: string | null;
  requestDateHp: string | null;
  expectedPickupDate: string | null;
  actualDeliveryPodDate: string | null;
  createdAt: string;
  updatedAt: string;
}

function PodDocumentLink({ path, attempted }: { path: string | null; attempted: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!path) {
      setUrl(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`/api/pod-url?path=${encodeURIComponent(path)}`)
      .then(r => r.json())
      .then(d => {
        if (!active) return;
        if (d.url) setUrl(d.url);
        else setError("Could not open");
      })
      .catch(() => active && setError("Could not open"))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [path]);

  // The courier uploads the document after the delivery scan, so the sync asks
  // once more later. Once that second try is done and still nothing arrived,
  // say so plainly instead of leaving a dash.
  if (!path) {
    return attempted ? (
      <span className="text-xs text-muted-foreground">POD not found</span>
    ) : (
      <span className="text-sm text-muted-foreground">—</span>
    );
  }
  if (loading) return <span className="text-xs text-muted-foreground">Loading…</span>;
  if (error || !url) {
    return <span className="text-xs text-destructive">{error ?? "Unavailable"}</span>;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline"
    >
      <FileText className="h-4 w-4" />
      View POD
    </a>
  );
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

function ReversePickupCard({
  record,
  defaultOpen = false,
}: {
  record: ReverseHistoryRecord;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  const rows: Array<[string, string]> = [
    ["Request #", record.requestNumber || "—"],
    ["Status", record.statusLabel || "—"],
    ["Display Status", record.displayStatus || "—"],
    ["Employee", record.employeeName || "—"],
    ["Email", record.emailId || "—"],
    ["Mobile", record.mobileNumber || "—"],
    ["Alternate Phone", record.alternatePhoneNumber || "—"],
    ["Serial Number", record.serialNumber || "—"],
    ["Model", record.model || "—"],
    ["Entity", record.entity || "—"],
    ["Image Type", record.imageType || "—"],
    ["Accessories", record.accessories || "—"],
    ["Reason", record.reason || "—"],
    ["Pickup Address", record.pickupAddress || "—"],
    ["Landmark", record.landmark || "—"],
    ["City", record.city || "—"],
    ["State", record.state || "—"],
    ["Pin Code", record.pinCode || "—"],
    ["Warehouse Location", record.warehouseLocation || "—"],
    ["Courier", record.courierName || "—"],
    ["Docket Number", record.docketNumber || "—"],
    ["Request Date (HP)", formatValue(record.requestDateHp)],
    ["Expected Pickup Date", formatValue(record.expectedPickupDate)],
    ["Pickup Date", formatValue(record.pickupDate)],
    ["Received Date", formatValue(record.receivedDate)],
    ["Received By", record.receivedBy || "—"],
    ["Inspection Date", formatValue(record.inspectionDate)],
    ["Inspection Remarks", record.inspectionRemarks || "—"],
    ["QC Result", record.qcResult || "—"],
    ["QC Date", formatValue(record.qcDate)],
    ["QC Remarks", record.qcRemarks || "—"],
    ["DC No", record.dcNo || "—"],
    ["E-Way Bill No", record.eWayBillNo || "—"],
    ["Actual Delivery/POD Date", formatValue(record.actualDeliveryPodDate)],
    ["Final Disposition", record.finalDisposition || "—"],
  ];

  return (
    <div className="rounded-lg border overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 w-full px-3 py-2.5 text-left hover:bg-muted/30 transition-colors"
      >
        <RotateCcw className="size-3 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-muted-foreground truncate">{record.requestNumber}</span>
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${statusColor(record.statusLabel)}`}>
              {record.statusLabel}
            </span>
          </div>
          <p className="text-sm font-medium truncate">{record.employeeName || record.serialNumber}</p>
        </div>
        <span className="text-xs text-muted-foreground shrink-0">
          {formatValue(record.pickupDate || record.requestDateHp || record.createdAt)}
        </span>
        {open ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-1.5">
          {rows.map(([label, value]) => (
            <div key={label} className="flex items-start gap-3">
              <span className="text-xs text-muted-foreground w-36 shrink-0">{label}</span>
              <span className="text-sm text-foreground font-medium break-words min-w-0">{value}</span>
            </div>
          ))}
          {record.podDocumentUrl && (
            <div className="flex items-start gap-3">
              <span className="text-xs text-muted-foreground w-36 shrink-0 pt-0.5">POD Document</span>
              <PodDocumentLink path={record.podDocumentUrl} attempted={true} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AssignmentCard({
  label,
  values,
  defaultOpen = false,
}: {
  label: string;
  values: Record<string, unknown>;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  function assignValue(fieldName: string): string {
    return formatValue(values[fieldName]);
  }

  const dateValue = values.assignedAt || values.requestDate;

  return (
    <div className="rounded-lg border overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 w-full px-3 py-2.5 text-left hover:bg-muted/30 transition-colors"
      >
        <User className="size-3 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <span className="text-xs font-semibold text-muted-foreground">{label}</span>
          <p className="text-sm font-medium truncate">{String(values.employeeName ?? "—")}</p>
        </div>
        {dateValue != null && (
          <span className="text-xs text-muted-foreground shrink-0">
            {new Date(String(dateValue)).toLocaleDateString("en-CA")}
          </span>
        )}
        {open ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-4">
          {Object.entries(fields).map(([section, sectionFields]) => (
            <div key={section}>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2 pb-1 border-b">
                {section}
              </h4>
              <div className="space-y-1.5">
                {sectionFields.map((field) => {
                  const fieldName = toFieldName(field.label);
                  const value = assignValue(fieldName);
                  return (
                    <div key={fieldName} className="flex items-start gap-3">
                      <span className="text-xs text-muted-foreground w-36 shrink-0">{field.label}</span>
                      <span className="text-sm text-foreground font-medium break-words min-w-0">{value}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function InventoryDetailDrawer({
  item,
  isAdmin,
  onClose,
}: {
  item: InventoryItem;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const { showAlert } = useAlert();

  const [showReassign, setShowReassign] = useState(false);
  const [reassigning, setReassigning] = useState(false);
  const reassignFormRef = useRef<HTMLFormElement>(null);
  const [records, setRecords] = useState<HistoryRecord[] | null>(null);
  const [reverseRecords, setReverseRecords] = useState<ReverseHistoryRecord[] | null>(null);
  const [historyTab, setHistoryTab] = useState<"forward" | "reverse">("forward");
  const [displayItem, setDisplayItem] = useState(item);
  const [entities, setEntities] = useState<string[]>([]);
  const [purposes, setPurposes] = useState<string[]>([]);
  const [imageTypes, setImageTypes] = useState<string[]>([]);
  const [adaptorAddeds, setAdaptorAddeds] = useState<string[]>([]);
  const [accessoryHeadsetMouses, setAccessoryHeadsetMouses] = useState<string[]>([]);
  const [stickerColours, setStickerColours] = useState<string[]>([]);
  const [allOptions, setAllOptions] = useState<{ id: string; category: string; value: string }[]>([]);

  const [selectedEntity, setSelectedEntity] = useState("");
  const [selectedPurpose, setSelectedPurpose] = useState("");
  const [selectedImageType, setSelectedImageType] = useState("");
  const [selectedAdaptor, setSelectedAdaptor] = useState("");
  const [selectedHeadset, setSelectedHeadset] = useState("");
  const [selectedSticker, setSelectedSticker] = useState("");

  useEffect(() => {
    let active = true;
    setDisplayItem(item);
    setRecords(null);
    setReverseRecords(null);
    setHistoryTab("forward");
    getAssignmentHistory(item.id)
      .then((data) => {
        if (active) setRecords(data);
      })
      .catch(() => {
        if (active) setRecords([]);
      });
    getReversePickupHistory(item.id, item.serialNumber)
      .then((data) => {
        if (active) setReverseRecords(data as ReverseHistoryRecord[]);
      })
      .catch(() => {
        if (active) setReverseRecords([]);
      });
    return () => {
      active = false;
    };
  }, [item]);

  useEffect(() => {
    getDistinctFieldValues().then((v) => {
      setAllOptions(v.allOptions);
      const hasNone = v.entities.length === 0 && v.purposes.length === 0 && v.imageTypes.length === 0
        && v.adaptorAddeds.length === 0 && v.accessoryHeadsetMouses.length === 0 && v.stickerColours.length === 0;
      if (hasNone) {
        seedDropdownOptions().then(() =>
          getDistinctFieldValues().then((v2) => {
            setEntities(v2.entities);
            setPurposes(v2.purposes);
            setImageTypes(v2.imageTypes);
            setAdaptorAddeds(v2.adaptorAddeds);
            setAccessoryHeadsetMouses(v2.accessoryHeadsetMouses);
            setStickerColours(v2.stickerColours);
            setAllOptions(v2.allOptions);
          })
        );
      } else {
        setEntities(v.entities);
        setPurposes(v.purposes);
        setImageTypes(v.imageTypes);
        setAdaptorAddeds(v.adaptorAddeds);
        setAccessoryHeadsetMouses(v.accessoryHeadsetMouses);
        setStickerColours(v.stickerColours);
      }
    });
  }, []);

  async function refreshDropdowns() {
    const v = await getDistinctFieldValues();
    setEntities(v.entities);
    setPurposes(v.purposes);
    setImageTypes(v.imageTypes);
    setAdaptorAddeds(v.adaptorAddeds);
    setAccessoryHeadsetMouses(v.accessoryHeadsetMouses);
    setStickerColours(v.stickerColours);
    setAllOptions(v.allOptions);
  }

  async function handleAddOption(category: "entity" | "purpose" | "imageType" | "adaptorAdded" | "accessoryHeadsetMouse" | "stickerColour", value: string) {
    if (!value.trim()) return;
    await addDropdownOption(category, value.trim());
    await refreshDropdowns();
    toast({ title: "Added", description: `"${value.trim()}" added to ${category}.`, variant: "success" });
  }

  async function handleDeleteOption(id: string) {
    await deleteDropdownOption(id);
    await refreshDropdowns();
    toast({ title: "Deleted", description: "Value removed.", variant: "success" });
  }

  async function handleReturnToStock() {
    if (!displayItem) return;
    const ok = await showAlert({
      title: "Return to stock?",
      description: `Mark ${displayItem.serialNumber} as returned to the warehouse. All assignment history is preserved.`,
      confirmLabel: "Return",
      cancelLabel: "Cancel",
    });
    if (!ok) return;

    try {
      await returnItemToStock(displayItem.id);
      const updated = await getInventoryItem(displayItem.id);
      if (updated) setDisplayItem(updated as InventoryItem);
      toast({ title: "Returned", description: "Item returned to stock.", variant: "success" });
      router.refresh();
    } catch (err: any) {
      toast({ title: "Error", description: (err.message && err.message.includes('React') ? 'Error updating inventory' : (err.message || 'An unexpected error occurred')), variant: "error" });
    }
  }

  async function handleCancelAssignment() {
    if (!displayItem) return;
    const ok = await showAlert({
      title: "Cancel assignment?",
      description: `Cancel ${displayItem.employeeName}'s assignment for ${displayItem.serialNumber}. The item will be marked as returned to the warehouse and the linked order will be cancelled. The assignment is saved to history as "Shipment Cancelled".`,
      confirmLabel: "Cancel Assignment",
      cancelLabel: "Back",
    });
    if (!ok) return;

    try {
      await cancelItemAssignment(displayItem.id);
      const updated = await getInventoryItem(displayItem.id);
      if (updated) setDisplayItem(updated as InventoryItem);
      toast({ title: "Cancelled", description: "Assignment cancelled. Item is available again.", variant: "success" });
      setRecords(null);
      getAssignmentHistory(displayItem.id).then(setRecords);
      router.refresh();
    } catch (err: any) {
      toast({ title: "Error", description: (err.message && err.message.includes('React') ? 'Error updating inventory' : (err.message || 'An unexpected error occurred')), variant: "error" });
    }
  }

  function setExpectedDeliveryDateFromSla(tatDays: number | null) {
    const form = reassignFormRef.current;
    if (!form) return;
    const slaField = form.elements.namedItem("slaStartDate") as HTMLInputElement | null;
    const expectedField = form.elements.namedItem("expectedDeliveryDate") as HTMLInputElement | null;
    if (!expectedField) return;
    const expected = calculateExpectedDeliveryDate(slaField?.value, tatDays);
    expectedField.value = expected ?? "";
    setSlaStatusFromDates();
  }

  function setSlaStatusFromDates() {
    const form = reassignFormRef.current;
    if (!form) return;
    const actualField = form.elements.namedItem("actualDeliveryDate") as HTMLInputElement | null;
    const expectedField = form.elements.namedItem("expectedDeliveryDate") as HTMLInputElement | null;
    const slaField = form.elements.namedItem("slaStatus") as HTMLInputElement | null;
    if (!slaField) return;
    slaField.value = calculateSlaStatus(actualField?.value ?? null, expectedField?.value ?? null);
  }

  function setDerivedLocationFields(city: string, state: string, odaLocation: string) {
    const form = reassignFormRef.current;
    if (!form) return;
    const zoneField = form.elements.namedItem("zone") as HTMLInputElement | null;
    if (zoneField) zoneField.value = calculateZone(city, state) ?? "";
    const tierField = form.elements.namedItem("tier") as HTMLInputElement | null;
    if (tierField) tierField.value = calculateTier(city, state) ?? "";
    const tatDays = calculateTatDays(city, state, odaLocation);
    const tatValue = tatDays === null ? "" : String(tatDays);
    const tatField = form.elements.namedItem("tat") as HTMLInputElement | null;
    if (tatField) tatField.value = tatValue;
    const deliveryTatField = form.elements.namedItem("deliveryTatDays") as HTMLInputElement | null;
    if (deliveryTatField) deliveryTatField.value = tatValue;
    setExpectedDeliveryDateFromSla(tatDays);
  }

  function handlePincodeLocation(city: string, state: string) {
    const form = reassignFormRef.current;
    const odaLocation = (form?.elements.namedItem("odaLocation") as HTMLInputElement | null)?.value ?? "";
    setDerivedLocationFields(city, state, odaLocation);
  }

  function handleReassignLocationChange(e: React.FormEvent<HTMLFormElement>) {
    const target = e.target as HTMLInputElement;
    if (target.name !== "city" && target.name !== "state" && target.name !== "odaLocation") return;
    const form = e.currentTarget;
    const city = (form.elements.namedItem("city") as HTMLInputElement | null)?.value ?? "";
    const state = (form.elements.namedItem("state") as HTMLInputElement | null)?.value ?? "";
    const odaLocation = (form.elements.namedItem("odaLocation") as HTMLInputElement | null)?.value ?? "";
    setDerivedLocationFields(city, state, odaLocation);
  }

  async function handleReassign(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    setReassigning(true);
    try {
      await reassignItem(displayItem.id, fd);
      const updated = await getInventoryItem(displayItem.id);
      if (updated) setDisplayItem(updated as InventoryItem);
      toast({ title: "Assigned", description: "New assignment recorded.", variant: "success" });
      setShowReassign(false);
      setRecords(null);
      getAssignmentHistory(displayItem.id).then(setRecords);
      router.refresh();
    } catch (err: any) {
      toast({ title: "Error", description: (err.message && err.message.includes('React') ? 'Error updating inventory' : (err.message || 'An unexpected error occurred')), variant: "error" });
    } finally {
      setReassigning(false);
    }
  }

  const deliveredToUser = displayItem && isCurrentlyDeliveredToUser(displayItem);
  const currentName = displayItem.employeeName;
  const currentRecord =
    records !== null && currentName && records[0]?.employeeName === currentName ? records[0] : null;
  const rawPrevious = records !== null ? (currentRecord ? records.slice(1) : records) : [];
  const seen = new Set<string>();
  const previousRecords = rawPrevious.filter((r) => {
    const name = (r.employeeName ?? "").trim();
    // Named records dedupe by name; nameless records are kept (keyed by id) so
    // imported history is never silently hidden from the drawer.
    const key = name || r.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return (
    <>
      <div
        className="fixed inset-0 bg-black/30 z-40 animate-in fade-in"
        onClick={onClose}
      />
      <div className="fixed top-0 right-0 h-full w-full max-w-lg bg-background shadow-2xl z-50 overflow-y-auto animate-in slide-in-from-right">
        <div className="sticky top-0 bg-background border-b flex items-center justify-between px-6 py-4 z-10">
          <div className="min-w-0">
            <h2 className="text-lg font-bold truncate">{displayItem.serialNumber}</h2>
            <p className="text-xs text-muted-foreground truncate">{displayItem.model}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isAdmin && (
              <Link
                href={`/dashboard/inventory/${displayItem.id}`}
                className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                <Pencil className="size-3.5" />
                Edit
              </Link>
            )}
            <button
              onClick={onClose}
              className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              <X className="size-5" />
            </button>
          </div>
        </div>

        <div className="px-6 py-4 space-y-6">
          {/* Status badge */}
          <div>
            <span className={`px-3 py-1 rounded-full text-xs font-semibold ${inventoryStatusStyle(displayItem.status)}`}>
              {inventoryStatusLabel(displayItem.status)}
            </span>
          </div>

          {/* All Assignments */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold flex items-center gap-2">
                <History className="size-4" />
                Assignment History
              </h3>
            </div>

            <div className="inline-flex rounded-lg border bg-muted/30 p-1 gap-1">
              <button
                type="button"
                onClick={() => setHistoryTab("forward")}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  historyTab === "forward"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Forward{records ? ` (${(displayItem.employeeName ? 1 : 0) + previousRecords.length})` : ""}
              </button>
              <button
                type="button"
                onClick={() => setHistoryTab("reverse")}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  historyTab === "reverse"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Reverse{reverseRecords ? ` (${reverseRecords.length})` : ""}
              </button>
            </div>

            {historyTab === "forward" ? (
              records === null ? (
                <p className="text-xs text-muted-foreground">Loading...</p>
              ) : (
                <div className="space-y-2">
                  {displayItem.employeeName ? (
                    <AssignmentCard
                      label="Current Assignment"
                      values={displayItem as unknown as Record<string, unknown>}
                      defaultOpen
                    />
                  ) : (
                    <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                      No current assignment.
                    </div>
                  )}

                  {previousRecords.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        Previous Assignments
                      </h4>
                      {previousRecords.map((r, i) => (
                        <AssignmentCard
                          key={r.id}
                          label={r.employeeName ? (i === 0 ? "Previous User" : `Previous #${i + 1}`) : "Unassigned record"}
                          values={r as unknown as Record<string, unknown>}
                        />
                      ))}
                    </div>
                  )}

                  {!displayItem.employeeName && previousRecords.length === 0 && (
                    <p className="text-xs text-muted-foreground">No forward assignment history found.</p>
                  )}
                </div>
              )
            ) : reverseRecords === null ? (
              <p className="text-xs text-muted-foreground">Loading...</p>
            ) : reverseRecords.length === 0 ? (
              <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                No reverse pickup history found for this asset.
              </div>
            ) : (
              <div className="space-y-2">
                {reverseRecords.map((r, i) => (
                  <ReversePickupCard key={r.id} record={r} defaultOpen={i === 0} />
                ))}
              </div>
            )}
          </div>

          {deliveredToUser && displayItem && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              <p className="font-semibold">Reverse pickup required</p>
              <p className="mt-1">{reversePickupRequiredMessage(displayItem?.serialNumber, displayItem?.employeeName)}</p>
              <Link href="/dashboard/reverse-pickup" className="mt-2 inline-block font-semibold underline underline-offset-2">
                Open Reverse Pickup
              </Link>
            </div>
          )}

          {/* Actions */}
          {isAdmin && (
            <div className="space-y-3">
              {!deliveredToUser && isDeployedStatus(displayItem.status) && (
                <button
                  onClick={handleReturnToStock}
                  className="flex items-center gap-2 rounded-lg bg-amber-100 text-amber-800 px-3 py-2 text-sm font-medium hover:bg-amber-200 transition-colors w-full"
                >
                  <RotateCcw className="size-4" />
                  Return to Stock
                </button>
              )}

              {!deliveredToUser && isDeployedStatus(displayItem.status) && displayItem.employeeName && (
                <button
                  onClick={handleCancelAssignment}
                  className="flex items-center gap-2 rounded-lg bg-red-100 text-red-800 px-3 py-2 text-sm font-medium hover:bg-red-200 transition-colors w-full"
                >
                  <X className="size-4" />
                  Cancel Assignment
                </button>
              )}

              {!showReassign && (
                <button
                  onClick={() => setShowReassign(true)}
                  className="flex items-center gap-2 rounded-lg bg-blue-100 text-blue-800 px-3 py-2 text-sm font-medium hover:bg-blue-200 transition-colors w-full"
                >
                  <ArrowRight className="size-4" />
                  {records && records.length > 0 ? "Assign to New User" : "Assign This Laptop"}
                </button>
              )}

              {showReassign && (
                <form ref={reassignFormRef} onSubmit={handleReassign} onChange={handleReassignLocationChange} className="rounded-lg border p-4 space-y-3">
                  <p className="text-xs font-semibold text-muted-foreground">
                    New Assignment for {displayItem.serialNumber}
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    <input name="partner" placeholder="Partner" defaultValue="DEVIT" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    <input name="sr" placeholder="Sr #" type="number" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    {!isAdmin && !!displayItem.entity?.trim() ? (
                      <div className="space-y-1">
                        <input
                          type="text"
                          defaultValue={displayItem.entity}
                          disabled
                          placeholder="Entity"
                          className="w-full cursor-not-allowed rounded-lg border bg-muted px-3 py-2 text-sm text-muted-foreground"
                        />
                        <span className="block text-[10px] leading-tight text-muted-foreground">
                          Locked — only an admin can change the entity.
                        </span>
                      </div>
                    ) : (
                      <ManageableDropdown
                        name="entity"
                        placeholder="Entity"
                        value={selectedEntity}
                        onChange={setSelectedEntity}
                        options={entities}
                        allOptions={allOptions}
                        category="entity"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                      />
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input name="employeeName" placeholder="Employee Name" required className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    <input name="emailId" type="text" placeholder="Email ID" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input name="mobileNumber" placeholder="Mobile Number" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    <input name="alternatePhoneNumber" placeholder="Alternate Phone" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                  </div>
                  
                  <input name="shippingAddress" placeholder="Shipping Address" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                  
                  <PincodeInput onLocationChange={handlePincodeLocation} />

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <ManageableDropdown
                        name="purpose"
                        placeholder="Purpose"
                        value={selectedPurpose}
                        onChange={setSelectedPurpose}
                        options={purposes}
                        allOptions={allOptions}
                        category="purpose"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                      />
                    </div>
                    <div>
                      <ManageableDropdown
                        name="imageType"
                        placeholder="Image Type"
                        value={selectedImageType}
                        onChange={setSelectedImageType}
                        options={imageTypes}
                        allOptions={allOptions}
                        category="imageType"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                        required
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-xs text-muted-foreground block mb-1">Request Date</label>
                      <input name="requestDate" type="date" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    </div>
                    <div>
                      <label className="text-xs text-muted-foreground block mb-1">Count</label>
                      <input name="count" type="number" min="1" defaultValue="1" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                    </div>
                  </div>

                  <div className="pt-2 border-t mt-2">
                    <p className="text-xs font-semibold text-muted-foreground mb-2">Timeline & SLA</p>
                    <div className="grid grid-cols-2 gap-2 mb-2">
                      <input name="emailReceivedHour" placeholder="Email Received Hour (14:30)" required className="w-full rounded-lg border px-3 py-2 text-sm bg-background" onChange={(e) => {
                        const result = calculateCutoff(e.target.value);
                        const form = e.currentTarget.closest("form");
                        if (!form) return;
                        const cutoffField = form.querySelector<HTMLInputElement>('input[name="cutOffStatus"]');
                        const slaField = form.querySelector<HTMLInputElement>('input[name="slaStartDate"]');
                        if (result) {
                          if (cutoffField) cutoffField.value = result.cutOffStatus;
                          if (slaField) slaField.value = result.slaStartDate;
                        } else {
                          if (cutoffField) cutoffField.value = "";
                        }
                        const tatField = form.querySelector<HTMLInputElement>('input[name="deliveryTatDays"]');
                        setExpectedDeliveryDateFromSla(tatField?.value ? parseInt(tatField.value, 10) : null);
                      }} />
                      <input name="cutOffStatus" placeholder="Cut Off Status" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                    </div>
                    <div className="grid grid-cols-2 gap-2 mb-2">
                      <div>
                        <label className="text-xs text-muted-foreground block mb-1">SLA Start Date <span className="text-red-500">*</span></label>
                        <input name="slaStartDate" type="date" required readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                      </div>
                      <div>
                        <label className="text-xs text-muted-foreground block mb-1">Expected Delivery Date</label>
                        <input name="expectedDeliveryDate" type="date" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" onChange={() => setSlaStatusFromDates()} />
                      </div>
                      <div>
                        <label className="text-xs text-muted-foreground block mb-1">Actual Delivery Date</label>
                        <input
                          name="actualDeliveryDate"
                          type="date"
                          readOnly
                          defaultValue={displayItem.actualDeliveryDate ? new Date(displayItem.actualDeliveryDate).toISOString().slice(0, 10) : ""}
                          className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-3 gap-2 mb-2">
                      <input name="slaState" placeholder="State (SLA)" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                      <input name="zone" placeholder="Zone" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                      <input name="tier" placeholder="Tier" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                    </div>
                    <div className="grid grid-cols-3 gap-2 mb-2">
                      <select name="odaLocation" defaultValue="No" className="w-full rounded-lg border px-3 py-2 text-sm bg-background">
                        <option value="No">ODA: No</option>
                        <option value="Yes">ODA: Yes</option>
                      </select>
                      <input name="tat" placeholder="TAT" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                      <input name="deliveryTatDays" placeholder="Delivery TAT (Days)" type="number" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input name="slaStatus" placeholder="SLA Missed/Met" readOnly className="w-full rounded-lg border px-3 py-2 text-sm bg-background cursor-not-allowed" />
                      <div>
                        <label className="text-xs text-muted-foreground block mb-1">Acceptance Date</label>
                        <input name="laptopAcceptanceDate" type="date" className="w-full rounded-lg border px-3 py-2 text-sm bg-background" />
                      </div>
                    </div>
                  </div>

                  <div className="pt-2 border-t mt-2">
                    <p className="text-xs font-semibold text-muted-foreground mb-2">Accessories & Setup</p>
                    <div className="grid grid-cols-3 gap-2">
                      <ManageableDropdown
                        name="adaptorAdded"
                        placeholder="Adaptor Added"
                        value={selectedAdaptor}
                        onChange={setSelectedAdaptor}
                        options={adaptorAddeds}
                        allOptions={allOptions}
                        category="adaptorAdded"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                        required
                      />
                      <ManageableDropdown
                        name="accessoryHeadsetMouse"
                        placeholder="Headset/Mouse"
                        value={selectedHeadset}
                        onChange={setSelectedHeadset}
                        options={accessoryHeadsetMouses}
                        allOptions={allOptions}
                        category="accessoryHeadsetMouse"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                        required
                      />
                      <ManageableDropdown
                        name="stickerColour"
                        placeholder="Sticker Colour"
                        value={selectedSticker}
                        onChange={setSelectedSticker}
                        options={stickerColours}
                        allOptions={allOptions}
                        category="stickerColour"
                        onAdd={handleAddOption as any}
                        onDelete={handleDeleteOption}
                        required
                      />
                    </div>
                  </div>
                  <div className="flex gap-2 pt-1">
                    <button type="submit" disabled={reassigning} className="flex-1 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors">
                      {reassigning ? "Saving..." : "Save Assignment"}
                    </button>
                    <button type="button" onClick={() => setShowReassign(false)} className="rounded-lg border px-3 py-2 text-sm font-medium hover:bg-muted transition-colors">
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* Hardware & Specs */}
          {Object.entries(fields).map(([section, sectionFields]) => (
            <div key={section}>
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3 pb-1 border-b">
                {section}
              </h3>
              <div className="space-y-2.5">
                {(section === "Delivery & Tracking"
                  // Both are captured by the reverse-pickup flow; they are never
                  // manual fields, so they stay out of the shared editable form
                  // config.
                  ? [
                      ...sectionFields,
                      { label: "Return Pickup Date", type: "date" },
                      { label: "Asset Received in Warehouse", type: "date" },
                    ]
                  : sectionFields
                ).map((field) => {
                  const fieldName = toFieldName(field.label);
                  const value = getValue(displayItem, fieldName);
                  const isStatus = fieldName === "status" || fieldName === "trackingStatus";
                  if (fieldName === "podDocument" || fieldName === "podDocumentUrl") {
                    return (
                      <div key={fieldName} className="flex items-start gap-3">
                        <span className="text-xs text-muted-foreground w-36 shrink-0 pt-0.5">
                          {field.label}
                        </span>
                        <PodDocumentLink
                          path={displayItem.podDocumentUrl ?? null}
                          attempted={!!displayItem.podAttemptedAt}
                        />
                      </div>
                    );
                  }
                  return (
                    <div key={fieldName} className="flex items-start gap-3">
                      <span className="text-xs text-muted-foreground w-36 shrink-0 pt-0.5">
                        {field.label}
                      </span>
                      {isStatus && value !== "—" ? (
                          <span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                          fieldName === "status"
                            ? inventoryStatusStyle(String(value))
                            : statusColor(value)
                        }`}>
                          {fieldName === "status" ? inventoryStatusLabel(String(value)) : value}
                        </span>
                      ) : (
                        <span className="text-sm text-foreground font-medium break-words min-w-0">
                          {value}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
