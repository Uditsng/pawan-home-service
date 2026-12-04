"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";
import { Button } from "@/components/ui/Button";

interface WalletPaginationProps {
  currentPage: number;
  pageSize: number;
  totalItems: number;
  itemName: string;
  pageParam: string;
  limitParam: string;
}

export default function WalletPagination({
  currentPage,
  pageSize,
  totalItems,
  itemName,
  pageParam,
  limitParam,
}: WalletPaginationProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const pathname = usePathname();

  if (totalItems <= 0) return null;

  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const effectivePage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (effectivePage - 1) * pageSize;
  const displayStart = Math.min(totalItems, startIndex + 1);
  const displayEnd = Math.min(totalItems, startIndex + pageSize);

  const updateQuery = (page: number, limit?: number) => {
    const params = new URLSearchParams(searchParams ? searchParams.toString() : "");
    params.set(pageParam, String(page));
    if (limit !== undefined) {
      params.set(limitParam, String(limit));
    }
    router.push(`${pathname}?${params.toString()}`, { scroll: false });
  };

  const pageNumbers: number[] = [];
  if (totalPages <= 5) {
    for (let i = 1; i <= totalPages; i++) pageNumbers.push(i);
  } else if (effectivePage <= 3) {
    for (let i = 1; i <= 5; i++) pageNumbers.push(i);
  } else if (effectivePage >= totalPages - 2) {
    for (let i = totalPages - 4; i <= totalPages; i++) pageNumbers.push(i);
  } else {
    for (let i = effectivePage - 2; i <= effectivePage + 2; i++) pageNumbers.push(i);
  }

  return (
    <div className="bg-surface-dim/30 border-t border-outline-variant/15 p-3.5 flex flex-col sm:flex-row items-center justify-between gap-4">
      <div className="text-xs font-bold text-on-surface-variant/60">
        Showing <span className="text-primary">{displayStart}</span> to{" "}
        <span className="text-primary">{displayEnd}</span> of{" "}
        <span className="text-primary">{totalItems.toLocaleString("en-IN")}</span> {itemName}
      </div>

      <div className="flex items-center gap-3">
        {/* Rows per page selector */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black uppercase tracking-wider text-on-surface-variant/40">
            Rows:
          </span>
          <select
            value={pageSize}
            onChange={(e) => updateQuery(1, Number(e.target.value))}
            className="bg-surface-container-low text-primary text-xs font-bold px-2 py-1 rounded-lg border border-outline-variant/40 focus:outline-none cursor-pointer"
          >
            <option value={10}>10</option>
            <option value={15}>15</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
          </select>
        </div>

        {/* Nav buttons */}
        <div className="flex items-center gap-1.5">
          <Button
            variant="slate"
            onClick={() => updateQuery(Math.max(1, effectivePage - 1))}
            disabled={effectivePage <= 1}
            className="px-2 py-1 h-8 rounded-xl disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
            aria-label="Previous page"
          >
            <span className="material-symbols-outlined text-base">chevron_left</span>
          </Button>

          {pageNumbers.map((pageNum) => (
            <button
              key={pageNum}
              type="button"
              onClick={() => updateQuery(pageNum)}
              className={`w-8 h-8 rounded-xl text-xs font-black transition-all cursor-pointer ${
                effectivePage === pageNum
                  ? "bg-primary text-white shadow-md shadow-primary/20"
                  : "text-on-surface-variant hover:bg-surface-container-high"
              }`}
            >
              {pageNum}
            </button>
          ))}

          <Button
            variant="slate"
            onClick={() => updateQuery(Math.min(totalPages, effectivePage + 1))}
            disabled={effectivePage >= totalPages}
            className="px-2 py-1 h-8 rounded-xl disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
            aria-label="Next page"
          >
            <span className="material-symbols-outlined text-base">chevron_right</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
