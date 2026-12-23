"use client";

import React, { useEffect, useMemo, useState } from "react";
import HeightForkTimeline from "./HeightForkTimeline";

type AnalysisFlag = {
  key?: string;
  icon?: string;
  title?: string;
  tooltip?: string;
  details?: Record<string, unknown>;
};

interface AnalysisData {
  flags?: AnalysisFlag[];
}

interface BlockWithAnalysis {
  height: number;
  block_hash: string;
  analysis?: AnalysisData;
}

export default function AnalyticsPanel({ height }: { height: number }) {
  const [block, setBlock] = useState<BlockWithAnalysis | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        setLoading(true);
        const blockRes = await fetch(`/api/blocks?height=${height}&n=1`, { cache: "no-store" });
        const blockData = await blockRes.json();
        const items: BlockWithAnalysis[] = Array.isArray(blockData.blocks) ? blockData.blocks : [];
        const found = items.find((b) => b.height === height) || null;

        if (!cancelled) {
          setBlock(found);
        }
      } catch {
        if (!cancelled) {
          setBlock(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    if (height > 0) load();
    return () => {
      cancelled = true;
    };
  }, [height]);

  const flags = useMemo<AnalysisFlag[]>(() => {
    if (!block || !block.analysis || !Array.isArray(block.analysis.flags)) return [];
    return block.analysis.flags as AnalysisFlag[];
  }, [block]);

  // pools whose coinbase at this height is invalid (the backend's finding): marked on their fork-timeline rows
  const invalidPools = useMemo(() => {
    const f = flags.find((x) => x.key === "invalid_coinbase_no_merkle");
    const offenders = (f?.details as { offenders?: Array<{ pool_name?: string }> } | undefined)?.offenders ?? [];
    return [...new Set(offenders.map((o) => o.pool_name).filter((p): p is string => !!p))];
  }, [flags]);

  if (loading) {
    return (
      <div className="border border-border rounded-md p-3 bg-card text-xs opacity-70">Loading analytics…</div>
    );
  }

  function renderPrevHashFork() {
    return <HeightForkTimeline height={height} invalidCoinbasePools={invalidPools} />;
  }

  function renderInvalidTemplates(flag: AnalysisFlag) {
    const offenders = (flag.details && (flag.details as { offenders?: Array<{ pool_name?: string; total_sats?: number; subsidy_sats?: number; reason?: string }> }).offenders) || [];
    if (!offenders || offenders.length === 0) return null;
    // Helpers
    const MAX_MONEY_SATS = 21_000_000 * 100_000_000;
    const toBtc = (sats: number | undefined) => typeof sats === 'number' ? (sats / 100_000_000).toFixed(8) : 'n/a';
    // Aggregate by pool
    const byPool = new Map<string, { 
      pool: string; 
      count: number; 
      maxOverSats: number; 
      maxTotalSats: number; 
      subsidySats: number | undefined;
      hasOutOfBounds: boolean;
    }>();
    offenders.forEach((o) => {
      const name = o.pool_name || "Unknown";
      const total = o.total_sats ?? 0;
      const over = total - (o.subsidy_sats ?? 0);
      const isBounds = o.reason === "out_of_bounds";
      const prev = byPool.get(name);
      if (prev) {
        prev.count += 1;
        prev.maxOverSats = Math.max(prev.maxOverSats, over);
        prev.maxTotalSats = Math.max(prev.maxTotalSats, total);
        prev.subsidySats = typeof o.subsidy_sats === 'number' ? o.subsidy_sats : prev.subsidySats;
        prev.hasOutOfBounds = prev.hasOutOfBounds || isBounds;
      } else {
        byPool.set(name, { pool: name, count: 1, maxOverSats: over, maxTotalSats: total, subsidySats: o.subsidy_sats, hasOutOfBounds: isBounds });
      }
    });
    const items = Array.from(byPool.values()).sort((a, b) => b.count - a.count || a.pool.localeCompare(b.pool));
    return (
      <div className="mt-4">
        <div className="text-sm font-semibold mb-2">Invalid Coinbase Templates</div>
        <ul className="text-xs space-y-1">
          {items.map((it) => {
            const detail = it.maxTotalSats > MAX_MONEY_SATS
              ? ' (exceeds 21M BTC limit)'
              : it.hasOutOfBounds || it.maxTotalSats < 0
              ? ' (out-of-bounds coinbase output)'
              : typeof it.subsidySats === 'number' && it.maxTotalSats > it.subsidySats
              ? ` (subsidy ${toBtc(it.subsidySats)} BTC, over +${toBtc(it.maxOverSats)} BTC)`
              : typeof it.subsidySats === 'number'
              ? ' (out-of-bounds coinbase output)'
              : '';
            return (
              <li key={it.pool} className="flex items-center justify-between border border-border rounded-sm px-2 py-1 bg-background/60">
                <span className="truncate mr-2">{it.pool}</span>
                <span className="opacity-80 whitespace-nowrap">
                  {it.count}× • max total {toBtc(it.maxTotalSats)} BTC{detail}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div className="border border-border rounded-md p-3 bg-card">
      {flags.length === 0 ? (
        <div className="text-xs opacity-70">None</div>
      ) : (
        flags.map((f, i) => (
          <div key={`${f.key || i}`}>
            {f.key === "prev_hash_fork" && renderPrevHashFork()}
            {f.key === "invalid_coinbase_no_merkle" && renderInvalidTemplates(f)}
          </div>
        ))
      )}
    </div>
  );
}
