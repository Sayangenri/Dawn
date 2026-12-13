"use client";

import type { TokenListItem } from "@firstlight/core";
import { useEffect, useState } from "react";
import { Button, PillFilter, Sheet } from "./ui";

/** Sorting and filters for the trending and new lists. They run on the list already loaded, so they're instant. */
export type SortKey = "default" | "volume" | "gainers" | "liquidity" | "newest" | "mcap";

export interface MarketFilters {
  sort: SortKey;
  minLiquidityUsd: number;
  minVolumeUsd: number;
  /** 0 means any age. */
  maxAgeHours: number;
  mcap: "any" | "micro" | "small" | "mid" | "large";
  hideBoosted: boolean;
}

export const DEFAULT_FILTERS: MarketFilters = { sort: "default", minLiquidityUsd: 0, minVolumeUsd: 0, maxAgeHours: 0, mcap: "any", hideBoosted: false };

const SORTS: Array<{ value: SortKey; label: string }> = [
  { value: "default", label: "Default" },
  { value: "volume", label: "Volume" },
  { value: "gainers", label: "Top gainers" },
  { value: "liquidity", label: "Liquidity" },
  { value: "newest", label: "Newest" },
  { value: "mcap", label: "Market cap" },
];
const LIQUIDITY = [
  { value: 0, label: "Any" },
  { value: 10_000, label: "$10K+" },
  { value: 50_000, label: "$50K+" },
  { value: 250_000, label: "$250K+" },
  { value: 1_000_000, label: "$1M+" },
];
const VOLUME = [
  { value: 0, label: "Any" },
  { value: 10_000, label: "$10K+" },
  { value: 100_000, label: "$100K+" },
  { value: 1_000_000, label: "$1M+" },
];
const AGE = [
  { value: 0, label: "Any" },
  { value: 1, label: "Under 1h" },
  { value: 6, label: "Under 6h" },
  { value: 24, label: "Under 24h" },
  { value: 168, label: "Under 7d" },
];
const MCAP: Array<{ value: MarketFilters["mcap"]; label: string }> = [
  { value: "any", label: "Any" },
  { value: "micro", label: "Under $1M" },
  { value: "small", label: "$1M–$10M" },
  { value: "mid", label: "$10M–$100M" },
  { value: "large", label: "$100M+" },
];
const MCAP_RANGE: Record<MarketFilters["mcap"], [number, number]> = {
  any: [0, Infinity],
  micro: [0, 1e6],
  small: [1e6, 1e7],
  mid: [1e7, 1e8],
  large: [1e8, Infinity],
};

const STORAGE_KEY = "firstlight.tokenFilters";

/** How many filters are narrowing the list, for the button's badge. Sorting isn't counted. */
export function activeFilterCount(f: MarketFilters): number {
  return [f.minLiquidityUsd > 0, f.minVolumeUsd > 0, f.maxAgeHours > 0, f.mcap !== "any", f.hideBoosted].filter(Boolean).length;
}

const mcapOf = (t: TokenListItem) => Number(t.marketCapUsd ?? t.fdvUsd ?? NaN);

export function applyMarketFilters(items: TokenListItem[], f: MarketFilters, now = Date.now()): TokenListItem[] {
  const [lo, hi] = MCAP_RANGE[f.mcap];
  const out = items.filter((t) => {
    if (f.hideBoosted && t.boosted) return false;
    if (f.minLiquidityUsd > 0 && !(Number(t.liquidityUsd ?? 0) >= f.minLiquidityUsd)) return false;
    if (f.minVolumeUsd > 0 && !((t.volumeUsd?.h24 ?? 0) >= f.minVolumeUsd)) return false;
    if (f.maxAgeHours > 0 && !(t.pairCreatedAt && now - t.pairCreatedAt <= f.maxAgeHours * 3_600_000)) return false;
    if (f.mcap !== "any") {
      const m = mcapOf(t);
      if (!(m >= lo && m < hi)) return false;
    }
    return true;
  });
  const by = (key: (t: TokenListItem) => number) => out.sort((a, b) => (key(b) || 0) - (key(a) || 0));
  switch (f.sort) {
    case "volume":
      return by((t) => t.volumeUsd?.h24 ?? 0);
    case "gainers":
      return by((t) => t.priceChangePct?.h24 ?? -Infinity);
    case "liquidity":
      return by((t) => Number(t.liquidityUsd ?? 0));
    case "newest":
      return by((t) => t.pairCreatedAt ?? 0);
    case "mcap":
      return by((t) => mcapOf(t) || 0);
    default:
      return out;
  }
}

/** The viewer's filters, remembered on this device only. */
export function useMarketFilters(): [MarketFilters, (next: MarketFilters) => void] {
  const [filters, setFilters] = useState<MarketFilters>(DEFAULT_FILTERS);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) setFilters({ ...DEFAULT_FILTERS, ...(JSON.parse(saved) as Partial<MarketFilters>) });
    } catch {
      // Private mode or bad data: defaults are fine.
    }
  }, []);
  const update = (next: MarketFilters) => {
    setFilters(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Not remembered, but it still applies now.
    }
  };
  return [filters, update];
}

/** A sort row and a Filters button that opens the rest. */
export function TokenFilters({ filters, onChange, shown, total, className = "" }: { filters: MarketFilters; onChange(next: MarketFilters): void; shown: number; total: number; className?: string }) {
  const [open, setOpen] = useState(false);
  const count = activeFilterCount(filters);
  const set = <K extends keyof MarketFilters>(key: K, value: MarketFilters[K]) => onChange({ ...filters, [key]: value });
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={count ? `Filters, ${count} on` : "Filters"}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${count ? "border-signal/60 text-signal" : "border-line text-muted hover:text-ink"}`}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
          <path d="M4 6h16M7 12h10M10 18h4" />
        </svg>
        Filters{count ? ` · ${count}` : ""}
      </button>
      <PillFilter className="min-w-0 flex-1" value={filters.sort} onChange={(v) => set("sort", v)} options={SORTS} />
      <Sheet open={open} onClose={() => setOpen(false)} title="Filter tokens">
        <div className="space-y-4">
          <Group label="Liquidity">
            <PillFilter value={filters.minLiquidityUsd} onChange={(v) => set("minLiquidityUsd", v)} options={LIQUIDITY} />
          </Group>
          <Group label="24h volume">
            <PillFilter value={filters.minVolumeUsd} onChange={(v) => set("minVolumeUsd", v)} options={VOLUME} />
          </Group>
          <Group label="Market cap">
            <PillFilter value={filters.mcap} onChange={(v) => set("mcap", v)} options={MCAP} />
          </Group>
          <Group label="Pool age">
            <PillFilter value={filters.maxAgeHours} onChange={(v) => set("maxAgeHours", v)} options={AGE} />
          </Group>
          <label className="flex items-center justify-between text-sm">
            <span>Hide paid boosts</span>
            <input type="checkbox" checked={filters.hideBoosted} onChange={(e) => set("hideBoosted", e.target.checked)} className="h-4 w-4 accent-signal" />
          </label>
          <p className="num text-xs text-muted">
            Showing {shown} of {total} tokens.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" className="flex-1" onClick={() => onChange({ ...DEFAULT_FILTERS, sort: filters.sort })}>
              Reset
            </Button>
            <Button className="flex-1" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-muted">{label}</p>
      {children}
    </div>
  );
}
