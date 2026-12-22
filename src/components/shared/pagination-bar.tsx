"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";

interface PaginationBarProps {
  basePath: string;
  currentPage: number;
  totalPages: number;
  totalCount: number;
  limit: number;
  /**
   * Query params this bar reads and writes. Defaults to the forward table's
   * `page` / `limit`; tables that page independently (reverse queues sitting
   * behind the same route) pass their own names so one table's page never
   * moves another.
   */
  pageParam?: string;
  limitParam?: string;
}

const ALLOWED_LIMITS = new Set([10, 25, 50, 100]);

export function PaginationBar({ basePath, currentPage, totalPages, totalCount, limit, pageParam = "page", limitParam = "limit" }: PaginationBarProps) {
  const searchParams = useSearchParams();
  const router = useRouter();

  function safeLimit(value: number | string) {
    const parsed = Number.parseInt(String(value), 10);
    return ALLOWED_LIMITS.has(parsed) ? parsed : 25;
  }

  function safeBasePath(path: string) {
    // Keep navigation same-origin even if a caller passes an unexpected value.
    return path.startsWith("/") && !path.startsWith("//") ? path : "/";
  }

  // Keep every active view param (tab, sub-tab, search, filters) and only
  // change the page — rebuilding the query string used to silently drop the
  // active sub-tab and land the user on a different table.
  function hrefWith(pageValue: number, limitValue: number | string) {
    const params = new URLSearchParams(searchParams.toString());
    params.set(pageParam, String(pageValue));
    params.set(limitParam, String(safeLimit(limitValue)));
    params.delete("selected");
    return `${safeBasePath(basePath)}?${params.toString()}`;
  }

  return (
    <div className="flex items-center justify-between px-6 py-4 rounded-xl glass shadow-sm">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span>Rows per page:</span>
        <select
          defaultValue={limit}
          onChange={(e) => { router.push(hrefWith(1, e.target.value)); }}
          className="rounded-md border bg-background px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {[10, 25, 50, 100].map(n => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <span>
          {totalCount === 0 ? "0 items" : `${(currentPage - 1) * limit + 1}–${Math.min(currentPage * limit, totalCount)} of ${totalCount}`}
        </span>
      </div>
      <div className="flex items-center gap-1">
        <a
          href={hrefWith(currentPage - 1, limit)}
          className={`flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground transition-colors ${currentPage <= 1 ? "pointer-events-none opacity-30" : ""}`}
        >
          <ChevronLeft className="size-4" />
        </a>
        <span className="px-3 text-sm text-muted-foreground">
          Page {currentPage} of {totalPages}
        </span>
        <a
          href={hrefWith(currentPage + 1, limit)}
          className={`flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground transition-colors ${currentPage >= totalPages ? "pointer-events-none opacity-30" : ""}`}
        >
          <ChevronRight className="size-4" />
        </a>
      </div>
    </div>
  );
}
