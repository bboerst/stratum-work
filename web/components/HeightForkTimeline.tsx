"use client";

import React, { useEffect, useState } from "react";
import ForkTimeline from "./ForkTimeline";
import { reverseHex } from "@/utils/formatters";
import type { PrevHashStatus } from "@/lib/forkStatus";
import type { ParentKind } from "@/lib/parentKind";
import type { ArrivalBlock } from "@/lib/forkTimelineAxis";
import { rateLimitedMessage } from "@/lib/rateLimited";

interface Notification {
  pool_name?: string | null;
  timestamp: string;
  prev_hash: string;
}

interface AnalysisDataResult {
  height: number;
  mining_notifications?: Notification[];
  previous_block?: { hash?: string } | null;
  prev_hash_status?: Record<string, PrevHashStatus> | null;
  prev_hash_kind?: Record<string, ParentKind> | null;
  blocks?: ArrivalBlock[] | null;
}

interface HeightFork {
  notifications: Notification[];   // prev_hash in the timeline's (template) order
  canonicalHash?: string;
  status: Record<string, PrevHashStatus> | null;
  kind: Record<string, ParentKind> | null;
  blocks: ArrivalBlock[];
}

/**
 * The fork timeline of one height: every feed's templates at it (/api/analysis-data, with its POOL_BLACKLIST rule),
 * what each parent is, and the blocks at height - 1 and height with when they reached us. Only the fields the chart
 * reads are kept (a busy height's response is megabytes).
 */
export function useHeightFork(height: number): { data: HeightFork | null; loading: boolean; error: boolean; limited: string | null } {
  const [state, setState] = useState<{ height: number; data: HeightFork | null; error: boolean; limited?: string } | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetch(`/api/analysis-data?height=${height}`, { cache: "no-store", signal: ctl.signal })
      .then((r) => {
        const limited = rateLimitedMessage(r);
        if (limited) { setState({ height, data: null, error: true, limited }); return null; }
        return r.json();
      })
      .then((d: { results?: AnalysisDataResult[] } | null) => {
        if (d === null) return;   // limited (state already set)
        const r = (Array.isArray(d.results) ? d.results : []).find((x) => x.height === height);
        setState({
          height, error: false,
          data: r ? {
            notifications: (r.mining_notifications ?? []).map((n) => ({
              pool_name: n.pool_name, timestamp: n.timestamp, prev_hash: reverseHex(n.prev_hash),
            })),
            canonicalHash: r.previous_block?.hash,
            status: r.prev_hash_status ?? null,
            kind: r.prev_hash_kind ?? null,
            blocks: r.blocks ?? [],
          } : null,
        });
      })
      .catch((e) => { if (e?.name !== "AbortError") setState({ height, data: null, error: true }); });
    return () => ctl.abort();
  }, [height]);
  const current = state?.height === height ? state : null;
  return { data: current?.data ?? null, loading: current === null, error: current?.error ?? false, limited: current?.limited ?? null };
}

/** The shared fork chart (the height page's Findings and the Forks page's episode drill-in), loaded for a height. */
export default function HeightForkTimeline({ height, title, invalidCoinbasePools, kindHint }: {
  height: number;
  title?: string;
  invalidCoinbasePools?: string[] | null;
  /** Parents whose kind the caller knows (ForkTimeline's kindHint). */
  kindHint?: Record<string, ParentKind> | null;
}) {
  const { data, loading, error, limited } = useHeightFork(height);
  if (loading) return <div className="mt-2 text-xs text-muted-foreground">Loading fork…</div>;
  if (error) return <div className="mt-2 text-xs text-red-500">{limited ?? "Couldn\u2019t load the templates at this height."}</div>;
  if (!data || data.notifications.length === 0) return null;
  return (
    <ForkTimeline
      notifications={data.notifications}
      canonicalBlockHash={data.canonicalHash}
      prevHashStatus={data.status}
      prevHashKind={data.kind}
      blocks={data.blocks}
      invalidCoinbasePools={invalidCoinbasePools}
      kindHint={kindHint}
      title={title}
      height={height}
    />
  );
}
