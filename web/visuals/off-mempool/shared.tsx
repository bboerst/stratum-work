"use client";

import React, { useEffect, useState } from "react";
import { useOffPositions, type OffMempoolView } from "../framework/data";
import { VisualMessage } from "../framework/VisualFrame";
import { formatRuns } from "@/lib/offMempool";
import { tipAttrs } from "@/lib/touchTooltip";
import type { CoverageCounts, OffPoint } from "./selectors";

// Shared by the two views of the off-mempool visual (ByProvider.tsx, OffMempool.tsx by height).

export const pct = (s: number) => (s === 0 ? "0%" : s < 0.001 ? "<0.1%" : `${(s * 100).toFixed(s < 0.1 ? 1 : 0)}%`);

export const COMBINED_CAVEAT_TIP =
  "Combined total: per-transaction relay-policy classification is not yet stored. Where a provider's share is large, " +
  "almost all of those transactions fail Bitcoin Core's default relay policy (mostly zero-fee dust-output transactions " +
  "and descendants) rather than being transactions our node missed. The remainder is never labelled private.";

/** Loading, error (with retry), or empty state before any chart can be drawn. */
export function viewEmpty(view: OffMempoolView): React.ReactNode | null {
  if (view.loading && view.rows.length === 0 && !view.error) {
    return <VisualMessage>Loading blocks…</VisualMessage>;
  }
  if (view.error) {
    return (
      <VisualMessage>
        <div className="flex flex-col items-center gap-2 text-center" role="alert">
          <span>{view.error}</span>
          <button
            type="button"
            onClick={view.retry}
            className="border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
          >
            Retry
          </button>
        </div>
      </VisualMessage>
    );
  }
  if (view.recordFrom === null) {
    return <VisualMessage>The mempool recorder hasn&apos;t recorded a block yet.</VisualMessage>;
  }
  return null;
}

/** The active block's off-mempool positions, fetched after a short dwell (none for a block with 0 unseen). */
export function useDwellPositions(p: OffPoint | null) {
  const [dwell, setDwell] = useState<number | null>(null);
  useEffect(() => {
    if (!p || p.off === 0) return;
    const t = setTimeout(() => setDwell(p.height), 250);
    return () => clearTimeout(t);
  }, [p]);
  return useOffPositions(p && dwell === p.height ? dwell : null);
}

/** A block's hover/tap tooltip lines. */
export function BlockTip({
  p,
  runs,
  providerName,
  policySplit = false,
}: {
  p: OffPoint;
  runs: [number, number][] | undefined;
  providerName?: string;
  policySplit?: boolean;
}) {
  return (
    <>
      {providerName && <div className="text-muted-foreground">{providerName}</div>}
      <div className="font-medium tabular-nums">
        {p.height.toLocaleString("en-US")} · {p.pool}
      </div>
      <div className="tabular-nums">
        {p.off.toLocaleString("en-US")} of {p.txs.toLocaleString("en-US")} never in our mempool ({pct(p.share)})
      </div>
      {!policySplit && p.off > 0 && (
        <div className="text-muted-foreground">combined total (includes below default relay policy)</div>
      )}
      {runs && runs.length > 0 && <div className="text-muted-foreground tabular-nums">positions {formatRuns(runs)}</div>}
      <div className="text-muted-foreground">{new Date(p.time_s * 1000).toLocaleString()}</div>
    </>
  );
}

/** One-line coverage and measurement boundary footer (matching Fee revenue and Connections). */
export function CoverageFooter({
  view,
  coverage,
}: {
  view: OffMempoolView;
  coverage: CoverageCounts;
}) {
  if (view.tipHeight === null || view.recordFrom === null) return null;
  const shownFrom = Math.max(view.fromHeight ?? view.recordFrom, view.recordFrom);
  const parts: string[] = [];
  if (coverage.missed > 0) parts.push(`${coverage.missed} missed`);
  if (coverage.unchecked > 0) parts.push(`${coverage.unchecked} unchecked`);
  if (coverage.afterGap > 0) parts.push(`${coverage.afterGap} after a gap`);
  if (coverage.coinbaseOnly > 0) parts.push(`${coverage.coinbaseOnly} coinbase-only`);
  const beforeNote =
    view.fromHeight !== null && view.recordFrom > view.fromHeight
      ? ` Blocks below ${view.recordFrom.toLocaleString("en-US")} predate the mempool recorder and have no data.`
      : "";
  const resyncNote = view.resyncChecked
    ? ""
    : " Recorder resync check is still completing in the background; inter-block gap masking will update shortly.";
  const tip =
    `No data (${parts.length ? parts.join(", ") : "none"}) never counts as 0%.` +
    beforeNote +
    resyncNote +
    (view.policySplit
      ? ""
      : " Combined total: per-transaction Bitcoin Core default-relay-policy split is not yet stored in the database.");

  return (
    <p className="mt-2 text-xs text-muted-foreground tabular-nums" {...tipAttrs(tip)}>
      Heights {shownFrom.toLocaleString("en-US")}–{view.tipHeight.toLocaleString("en-US")}:{" "}
      {coverage.measured.toLocaleString("en-US")} of {coverage.total.toLocaleString("en-US")} blocks measured
      {coverage.noData > 0 ? `, ${coverage.noData.toLocaleString("en-US")} no data` : ""}
      {!view.resyncChecked ? " · checking recorder resyncs…" : ""}
      {!view.policySplit ? " · combined share (below default relay policy + remainder)" : ""}.
    </p>
  );
}
