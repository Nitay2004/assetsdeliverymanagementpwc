import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canModuleAction } from "@/lib/permissions";
import { saveFile, POD_BUCKET } from "@/lib/storage";
import { calculateSlaStatus } from "@/lib/sla-utils";
import { checkAbuseBudget, hashAbuseIdentity } from "@/lib/abuse-limit";
import {
  fetchTracking,
  downloadPod,
  latestEvent,
  latestDeliveredEvent,
  deliveredAt,
  isInTransitState,
  labelForState,
  pafexConfigured,
  PafexNotConfiguredError,
  type PafexTracking,
} from "@/lib/pafex";

const DEFAULT_LIMIT = 50;
// Every undelivered docket has to fit in one run. The cap used to be 200 while
// 279 dockets were pending, and since a docket that Pafex does not know keeps
// its old updated_at, the same 200 were rechecked forever and the rest never
// got a look in. It is now well clear of the backlog and of the volume new
// dockets add, so a run never silently leaves a tail unchecked.
const MAX_LIMIT = 3000;
const CONCURRENCY = 4;
const TRACKING_STATUS_DISPATCHED = "Dispatched";
const TRACKING_STATUS_DELIVERED = "Delivered";

// Pafex uploads the POD image after the delivery scan, so a docket is often
// delivered before its document exists. The delivery run stores the document or
// gives up; this many dockets get one extra look on a later run, after which the
// docket is stamped and never asked about again. Enough to catch a late upload
// without retrying the thousands of dockets that will never have one.
const POD_RETRY_LIMIT = 25;

// Only a docket with no stamp is retried. Re-selecting anything older than a
// window as well made every stamp expire and the retry repeat for ever, so the
// thousands of dockets that will never have a POD were asked about on every run.
const NOT_FOUND_AFTER_MS = 6 * 60 * 60 * 1000;

// A sync fans out to Pafex and writes tracking/POD state. Keep an explicit
// per-caller budget on top of the proxy's general API limiter so one caller
// cannot repeatedly drain the courier API or the write queue.
const SYNC_WINDOW = 10 * 60 * 1000;
const SYNC_MAX = 30;

// Rows with no tracking status yet are the ones that most need a lookup, and a
// bare `NOT: { trackingStatus: DELIVERED }` drops them: Postgres evaluates the
// comparison as unknown for a NULL column and never returns the row. The same
// guard keeps an in-transit event from dragging an already delivered item back
// to Dispatched when only some items on a docket were caught earlier.
const NOT_YET_DELIVERED: Prisma.InventoryItemWhereInput = {
  OR: [{ trackingStatus: null }, { trackingStatus: { not: TRACKING_STATUS_DELIVERED } }],
};

// Every docket on the inventory is checked, whatever courier name it carries.
// Names arrive from CSV imports in mixed case and spacing, and some rows have
// none at all, so narrowing by courier used to skip dockets Pafex does know,
// which left them stuck on a stale status.

// The sync walks the docket numbers that sit on the inventory items, because
// that is where a serial number actually lives. A Docket row, when one happens
// to exist, is kept in step with the items.
type DocketCandidate = {
  docketNumber: string;
  itemIds: string[];
  hasPod: boolean;
  /** Delivered already, in the run only to make a second attempt at the POD. */
  podRetry: boolean;
  docketId: string | null;
  orderId: string | null;
  orderStatus: string | null;
};

type SyncOutcome = {
  docketNumber: string;
  docketId: string | null;
  orderId: string | null;
  orderStatus: string | null;
  found: boolean;
  pafexStatus: string | null;
  pafexDescription: string | null;
  orderStatusChanged: string | null;
  itemsUpdated: number;
  pod: "fetched" | "already_present" | "unavailable" | "skipped" | "failed";
  podError?: string;
  error?: string;
};

function authorized(req: NextRequest): boolean {
  const key = process.env.PAFEX_SYNC_API_KEY;
  if (!key) return false;
  const header = req.headers.get("x-api-key");
  if (!header) return false;
  const a = Buffer.from(key);
  const b = Buffer.from(header);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  });

  await Promise.all(runners);
  return results;
}

async function markItemsInTransit(itemIds: string[]): Promise<number> {
  if (itemIds.length === 0) return 0;
  const result = await prisma.inventoryItem.updateMany({
    where: { id: { in: itemIds }, AND: [NOT_YET_DELIVERED] },
    data: {
      trackingStatus: TRACKING_STATUS_DISPATCHED,
      trackingSubStatus: labelForState("in_transit"),
    },
  });
  return result.count;
}

async function markItemsDelivered(
  itemIds: string[],
  deliveredOn: Date,
  docketNumber: string
): Promise<number> {
  if (itemIds.length === 0) return 0;

  const items = await prisma.inventoryItem.findMany({
    where: { id: { in: itemIds } },
    select: {
      id: true,
      expectedDeliveryDate: true,
      outwardDate1: true,
      outwardDate2: true,
      outwardDate3: true,
      outwardDate4: true,
      outwardDate5: true,
      outwardDate6: true,
    },
  });

  for (const item of items) {
    const dates: Record<string, Date> = {
      deliveryDate: deliveredOn,
      actualDeliveryDate: deliveredOn,
      latestDeliveryDate: deliveredOn,
    };
    if (!item.outwardDate1) dates.outwardDate1 = deliveredOn;
    else if (!item.outwardDate2) dates.outwardDate2 = deliveredOn;
    else if (!item.outwardDate3) dates.outwardDate3 = deliveredOn;
    else if (!item.outwardDate4) dates.outwardDate4 = deliveredOn;
    else if (!item.outwardDate5) dates.outwardDate5 = deliveredOn;
    else if (!item.outwardDate6) dates.outwardDate6 = deliveredOn;

    await prisma.inventoryItem.update({
      where: { id: item.id },
      data: {
        trackingStatus: TRACKING_STATUS_DELIVERED,
        trackingSubStatus: labelForState("delivered"),
        latestDocketNumber: docketNumber,
        latestTrackingStatus: TRACKING_STATUS_DELIVERED,
        ...dates,
        slaStatus: calculateSlaStatus(dates.actualDeliveryDate, item.expectedDeliveryDate),
      },
    });
  }

  return items.length;
}

async function markPodAttempted(itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return;
  await prisma.inventoryItem.updateMany({
    where: { id: { in: itemIds } },
    data: { podAttemptedAt: new Date() },
  });
}

async function fetchAndStorePod(
  tracking: PafexTracking,
  itemIds: string[],
  dryRun: boolean
): Promise<{ pod: SyncOutcome["pod"]; podError?: string }> {
  if (!tracking.pod_image) return { pod: "unavailable" };
  if (dryRun) return { pod: "skipped" };

  try {
    const file = await downloadPod(tracking.pod_image);
    const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${file.extension}`;
    const filePath = await saveFile(`${POD_BUCKET}/${fileName}`, file.buffer);
    await prisma.inventoryItem.updateMany({
      where: { id: { in: itemIds } },
      data: { podDocumentUrl: filePath },
    });
    return { pod: "fetched" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "POD download failed";
    return { pod: "failed", podError: message };
  }
}

async function loadCandidates(limit: number): Promise<DocketCandidate[]> {
  // Most dockets here were booked with other couriers, so Pafex answers notFound
  // for nearly every one of them on every run. Re-asking changes nothing and
  // costs a request each time, so a docket is left alone for a cool-off window
  // once Pafex has not heard of it. A docket Pafex does know is asked about on
  // every run, and so is any docket it has never seen, which is what makes a
  // newly booked shipment appear immediately.
  const cutoff = new Date(Date.now() - NOT_FOUND_AFTER_MS);
  const unknownToPafex = (
    await prisma.pafexDocketCheck.findMany({
      where: { lastFound: false },
      select: { docketNumber: true, checkedAt: true },
    })
  ).map(row => ({ number: row.docketNumber.trim(), at: row.checkedAt }));
  const unknownNumbers = new Set(unknownToPafex.map(row => row.number));
  const coolingDown = new Set(
    unknownToPafex.filter(row => row.at >= cutoff).map(row => row.number)
  );

  // Distinct docket numbers straight off the inventory items, skipping the ones
  // whose items are already delivered. Reading the rows newest-first and folding
  // them here keeps the window moving forward, instead of re-checking the same
  // alphabetical slice on every run.
  const recent = await prisma.inventoryItem.findMany({
    where: {
      docketNumber: { not: null },
      AND: [NOT_YET_DELIVERED],
    },
    select: { id: true, docketNumber: true, podDocumentUrl: true },
    orderBy: { updatedAt: "desc" },
    take: limit * 20,
  });

  const byDocket = new Map<string, string[]>();
  const podSet = new Set<string>();
  for (const item of recent) {
    const number = (item.docketNumber as string).trim();
    if (!number || number === "0") continue;
    if (coolingDown.has(number)) continue;
    if (!byDocket.has(number) && byDocket.size >= limit) continue;
    const list = byDocket.get(number);
    if (list) list.push(item.id);
    else byDocket.set(number, [item.id]);
    if (item.podDocumentUrl) podSet.add(number);
  }

  // A second pass over dockets that are already delivered but still have no
  // document. podAttemptedAt null means the docket has never been retried, so
  // those come first and oldest first within them. A stamped docket has already
  // had its one retry and is left alone for good.
  //
  // A docket Pafex has never heard of is left out entirely: there is no POD for
  // it to upload, so asking spends a request to learn the same thing again. If
  // the docket is ever booked with Pafex after all, the pending pass above finds
  // it and the check it records puts it back in this queue.
  const retryRows = await prisma.inventoryItem.findMany({
    where: {
      docketNumber: { not: null },
      trackingStatus: TRACKING_STATUS_DELIVERED,
      podDocumentUrl: null,
      podAttemptedAt: null,
    },
    select: { id: true, docketNumber: true },
    orderBy: [{ podAttemptedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    take: POD_RETRY_LIMIT * 20,
  });

  const podRetry = new Set<string>();
  for (const item of retryRows) {
    const number = (item.docketNumber as string).trim();
    if (!number || number === "0") continue;
    if (unknownNumbers.has(number)) continue;
    if (podRetry.has(number)) continue;
    if (podRetry.size >= POD_RETRY_LIMIT) continue;
    podRetry.add(number);
    const list = byDocket.get(number);
    if (list) list.push(item.id);
    else byDocket.set(number, [item.id]);
  }

  const numbers = [...byDocket.keys()];

  // Pull every item on those dockets, not only the ones inside the recency
  // window, so a whole docket moves to delivered together. No courier filter
  // here: the docket is the unit, whatever its items happen to be labelled.
  const allItems = await prisma.inventoryItem.findMany({
    where: { docketNumber: { in: numbers } },
    select: { id: true, docketNumber: true, podDocumentUrl: true },
  });
  for (const item of allItems) {
    const number = (item.docketNumber as string).trim();
    if (!byDocket.has(number)) continue;
    byDocket.get(number)!.push(item.id);
    if (item.podDocumentUrl) podSet.add(number);
  }

  // A Docket row is optional: the inventory is the source of truth, and office
  // has no docket rows at all. When one exists we keep its tracking fields and
  // advance the parent order too.
  const dockets = await prisma.docket.findMany({
    where: { docketNumber: { in: numbers } },
    select: {
      id: true,
      docketNumber: true,
      podDocumentUrl: true,
      orderId: true,
      order: { select: { status: true } },
    },
  });
  const docketByNumber = new Map(
    dockets.map(d => [(d.docketNumber as string).trim(), d])
  );

  return numbers.map(number => {
    const itemIds = byDocket.get(number) ?? [];
    const docket = docketByNumber.get(number);
    const hasPod = podSet.has(number) || !!docket?.podDocumentUrl;
    return {
      docketNumber: number,
      itemIds,
      hasPod,
      podRetry: podRetry.has(number),
      docketId: docket?.id ?? null,
      orderId: docket?.orderId ?? null,
      orderStatus: docket?.order.status ?? null,
    };
  });
}

async function syncDocket(docket: DocketCandidate, dryRun: boolean): Promise<SyncOutcome> {
  const outcome: SyncOutcome = {
    docketNumber: docket.docketNumber,
    docketId: docket.docketId,
    orderId: docket.orderId,
    orderStatus: docket.orderStatus,
    found: false,
    pafexStatus: null,
    pafexDescription: null,
    orderStatusChanged: null,
    itemsUpdated: 0,
    pod: "skipped",
  };

  let tracking: PafexTracking | null;
  try {
    tracking = await fetchTracking(docket.docketNumber);
  } catch (err) {
    // A request that failed is not an answer, so nothing is recorded and the
    // docket is asked about again on the next run.
    outcome.error = err instanceof Error ? err.message : "Tracking request failed";
    return outcome;
  }

  // A dry run must leave no trace, or the docket it probed would sit out its
  // cool-off and the next real run would skip it for no reason.
  if (!dryRun) {
    await prisma.pafexDocketCheck.upsert({
      where: { docketNumber: docket.docketNumber },
      create: { docketNumber: docket.docketNumber, lastFound: !!tracking },
      update: { lastFound: !!tracking, checkedAt: new Date() },
    });
  }

  if (!tracking) {
    outcome.pod = "skipped";
    // Pafex has never heard of this docket, so no document is ever going to
    // arrive for it. Count the attempt, otherwise the same oldest rows are asked
    // about on every run and the rest of the queue never gets reached.
    if (docket.podRetry && !dryRun) await markPodAttempted(docket.itemIds);
    return outcome;
  }

  outcome.found = true;

  // A docket counts as delivered when any event says so. Pafex appends in_transit
  // "PODDC IMAGE" scans after the delivery scan, so the newest event alone would
  // report a delivered shipment as still moving.
  const deliveredEvent = latestDeliveredEvent(tracking);
  const event = deliveredEvent ?? latestEvent(tracking);
  const delivered = !!deliveredEvent;
  const state = event?.event_state ?? null;

  outcome.pafexStatus = state;
  outcome.pafexDescription = event?.event_description ?? null;

  if (dryRun) {
    outcome.pod = tracking.pod_image ? "skipped" : "unavailable";
    if (delivered && docket.hasPod) outcome.pod = "already_present";
    return outcome;
  }

  // A retry docket is already delivered and its status is already correct, so
  // leave that and its dates alone and spend the run on the document only.
  if (docket.podRetry) {
    if (docket.hasPod) {
      outcome.pod = "already_present";
      return outcome;
    }
    const pod = await fetchAndStorePod(tracking, docket.itemIds, dryRun);
    outcome.pod = pod.pod;
    if (pod.podError) outcome.podError = pod.podError;
    if (pod.pod !== "failed") await markPodAttempted(docket.itemIds);
    return outcome;
  }

  if (docket.docketId) {
    await prisma.docket.update({
      where: { id: docket.docketId },
      data: {
        pafexTrackingFound: true,
        courierTrackingStatus: state,
        courierTrackingDescription: event?.event_description ?? null,
        lastTrackingEventAt: event?.event_at
          ? new Date(event.event_at.replace(" ", "T"))
          : null,
        lastTrackingSyncAt: new Date(),
      },
    });
  }

  if (delivered) {
    const on = deliveredAt(tracking) ?? new Date();
    outcome.itemsUpdated = await markItemsDelivered(docket.itemIds, on, docket.docketNumber);

    if (docket.hasPod) {
      outcome.pod = "already_present";
    } else {
      const pod = await fetchAndStorePod(tracking, docket.itemIds, dryRun);
      outcome.pod = pod.pod;
      if (pod.podError) outcome.podError = pod.podError;
    }
    return outcome;
  }

  if (isInTransitState(state)) {
    outcome.itemsUpdated = await markItemsInTransit(docket.itemIds);
  }

  return outcome;
}

export async function POST(req: NextRequest) {
  try {
    const sessionUser = await getSession();
    const apiKeyAuth = authorized(req);
    // This endpoint writes dockets, delivery dates, PODs and tracking state.
    // A view-only grant (including the default PWC role) must not be enough.
    const moduleAuth =
      !!sessionUser &&
      (canModuleAction(sessionUser.permissions, sessionUser.role, "logistics", "canEdit") ||
        canModuleAction(sessionUser.permissions, sessionUser.role, "warehouse", "canEdit"));
    if (!apiKeyAuth && !moduleAuth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Never store the raw API key in the counter key. A session caller is
    // identified by user id; a server-to-server caller by a hash of its key.
    const apiKeyHeader = req.headers.get("x-api-key");
    const callerIdentity = apiKeyAuth && apiKeyHeader
      ? `key:${hashAbuseIdentity(apiKeyHeader)}`
      : `user:${sessionUser?.id ?? "unknown"}`;
    const syncLimit = await checkAbuseBudget("pafex-sync", callerIdentity, SYNC_MAX, SYNC_WINDOW);
    if (!syncLimit.allowed) {
      return NextResponse.json(
        { error: "Too many sync requests. Try again later." },
        {
          status: 429,
          headers: {
            "Retry-After": String(syncLimit.retryAfterSeconds),
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (!pafexConfigured()) {
      return NextResponse.json(
        {
          error:
            "PAFEX_API_COMPANY_ID and PAFEX_CUSTOMER_CODE are not set on the server. Add them to .env and redeploy.",
        },
        { status: 503 }
      );
    }

    const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";
    const requestedLimit = Number(req.nextUrl.searchParams.get("limit") ?? DEFAULT_LIMIT);
    const limit = Math.min(
      MAX_LIMIT,
      Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : DEFAULT_LIMIT
    );

    const dockets = await loadCandidates(limit);

    const results = await runWithConcurrency(dockets, CONCURRENCY, docket =>
      syncDocket(docket, dryRun)
    );

    const notFoundDockets = results.filter(r => !r.error && !r.found).map(r => r.docketNumber);
    const failed = results.filter(r => r.error);

    const cooling = await prisma.pafexDocketCheck.count({
    where: { lastFound: false, checkedAt: { gte: new Date(Date.now() - NOT_FOUND_AFTER_MS) } },
  });

  return NextResponse.json({
      success: true,
      dryRun,
      checked: results.length,
      found: results.length - notFoundDockets.length - failed.length,
      notFound: notFoundDockets.length,
      notFoundDockets,
      coolingDown: cooling,
      failed: failed.length,
      errors: failed.map(f => ({ docketNumber: f.docketNumber, error: f.error })),
      delivered: results.filter(r => r.pafexStatus === "delivered").length,
      podsFetched: results.filter(r => r.pod === "fetched").length,
      itemsUpdated: results.reduce((sum, r) => sum + r.itemsUpdated, 0),
      results,
    });
  } catch (err) {
    if (err instanceof PafexNotConfiguredError) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    console.error("Pafex sync error:", err);
    return NextResponse.json({ error: "Pafex sync failed" }, { status: 500 });
  }
}