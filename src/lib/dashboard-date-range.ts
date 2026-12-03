// Shared parsing for the dashboard's `from` / `to` query params.
//
// The same helper is used by the page (to build the card counts) and by the
// server actions behind the card modals (to build the table queries), so a date
// filter can never make the card and its modal disagree. It also rejects junk
// values such as `?from=abc`, which used to reach Prisma as an Invalid Date and
// crash the whole dashboard.

export interface DashboardDateRange {
  from?: string | null;
  to?: string | null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns the value only when it is a real calendar date in `YYYY-MM-DD` form.
 * Impossible dates (e.g. 2026-02-31) are rejected instead of silently rolling
 * over to the next month.
 */
export function parseDateOnly(value: unknown): string | null {
  if (typeof value !== "string" || !DATE_ONLY.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (date.toISOString().slice(0, 10) !== value) return null;
  return value;
}

/**
 * Builds the Prisma `createdAt` filter for the dashboard. `to` is inclusive, so
 * the upper bound is the start of the following day.
 */
export function dashboardCreatedAt(
  range?: DashboardDateRange | null
): Record<string, Date> | undefined {
  if (!range) return undefined;

  const filter: Record<string, Date> = {};

  const from = parseDateOnly(range.from);
  if (from) filter.gte = new Date(`${from}T00:00:00.000Z`);

  const to = parseDateOnly(range.to);
  if (to) {
    const end = new Date(`${to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    filter.lt = end;
  }

  return Object.keys(filter).length > 0 ? filter : undefined;
}
