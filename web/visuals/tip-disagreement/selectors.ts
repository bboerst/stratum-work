import type { DisagreementKind, HeightDisagreement, PoolTipDisagreement, TipDisagreement } from "@/lib/tipDisagreement";

// Pure data shaping for Tip disagreement: unit-tested in __tests__/, no React or DOM here.

export type Sort = "affected" | "lag" | "pool";

/** A contiguous inclusive range [from, to] of heights where a pool had templates (so gaps draw as gaps). */
export interface ObservedSpan {
  from: number;
  to: number;
}

export interface ShapedPoolRow extends PoolTipDisagreement {
  observedSpans: ObservedSpan[];
}

export interface ShapedTipDisagreement {
  rows: ShapedPoolRow[];
  hiddenQuiet: number;
  anyDisagreements: boolean;
  anyTimedLag: boolean;
  anyReversions: boolean;
  anyOldTip: boolean;
  anyStaleParent: boolean;
  anyUntimedVpn: boolean;
  totalAffectedEvents: number;
}

export const KIND_LABEL: Record<DisagreementKind, string> = {
  reversion: "reverted to previous height",
  old_tip: "old-tip work after another connection moved on",
  stale_parent: "work on stale Bitcoin parent after active parent",
};

export const KIND_SHORT: Record<DisagreementKind, string> = {
  reversion: "Reversion",
  old_tip: "Old-tip lag",
  stale_parent: "Stale parent",
};

/** Format sub-block lag in ms (under 1 s) or seconds with ms-scale precision. */
export function formatLag(ms: number | null): string {
  if (ms === null) return "–";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1_000).toFixed(2)} s`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Exact ms string for hovers so sub-block timing stays readable alongside seconds. */
export function formatLagExact(ms: number | null): string {
  if (ms === null) return "untimed (VPN)";
  if (ms < 1_000) return `${Math.round(ms).toLocaleString("en-US")} ms`;
  return `${formatLag(ms)} (${Math.round(ms).toLocaleString("en-US")} ms)`;
}

/**
 * Compute contiguous observed height spans inside [fromHeight, toHeight] by excluding `missingHeights`.
 * Ensures unobserved heights render as empty gaps rather than a continuous track.
 */
export function observedSpans(fromHeight: number, toHeight: number, missingHeights: readonly number[]): ObservedSpan[] {
  if (fromHeight > toHeight) return [];
  const missing = new Set(missingHeights);
  const spans: ObservedSpan[] = [];
  let start: number | null = null;
  for (let h = fromHeight; h <= toHeight; h++) {
    if (missing.has(h)) {
      if (start !== null) {
        spans.push({ from: start, to: h - 1 });
        start = null;
      }
    } else if (start === null) {
      start = h;
    }
  }
  if (start !== null) spans.push({ from: start, to: toHeight });
  return spans;
}

export function poolTooltip(row: PoolTipDisagreement, blocks: number): string {
  const connParts: string[] = [];
  if (row.timed_conns > 0) connParts.push(`${row.timed_conns} timeable connection${row.timed_conns === 1 ? "" : "s"}`);
  if (row.vpn_conns > 0) connParts.push(`${row.vpn_conns} untimed VPN connection${row.vpn_conns === 1 ? "" : "s"}`);
  const lines = [
    `${row.pool}: ${row.affected_heights} of ${row.observed_heights} observed blocks affected (${blocks} blocks in window)`,
    `Connections: ${connParts.join(", ") || "none"}`,
  ];
  if (row.timed_conns < 2) {
    lines.push(
      row.timed_conns === 1
        ? "Only 1 timeable connection observed: same-connection reversions can be seen, not cross-connection lag."
        : "No timeable connections observed: only untimed intra-connection VPN reversions can be seen.",
    );
  }
  if (row.affected_heights > 0) {
    const breakdown: string[] = [];
    if (row.reversion_heights > 0) breakdown.push(`${row.reversion_heights} reversion`);
    if (row.old_tip_heights > 0) breakdown.push(`${row.old_tip_heights} old-tip lag`);
    if (row.stale_parent_heights > 0) breakdown.push(`${row.stale_parent_heights} stale parent`);
    lines.push(`Breakdown: ${breakdown.join(", ")} (${row.flagged_templates} fresh templates on conn ${row.flagged_conns.join(", ")})`);
    if (row.max_lag_ms !== null) {
      lines.push(`Lag: median ${formatLagExact(row.median_lag_ms)}, max ${formatLagExact(row.max_lag_ms)}`);
    } else {
      lines.push("Lag: untimed (VPN connection only)");
    }
  }
  if (row.missing_heights.length > 0) {
    lines.push(`Not observed at ${row.missing_heights.length} block${row.missing_heights.length === 1 ? "" : "s"} (shown as gaps).`);
  }
  return lines.join("\n");
}

export function eventTooltip(pool: string, ev: HeightDisagreement, lagThresholdMs: number): string {
  const connText = `conn ${ev.conns.join(", ")}`;
  const kindText = ev.kinds.map((k) => KIND_LABEL[k]).join("; ");
  const parts = [
    `${pool} at height ${ev.height.toLocaleString("en-US")} (${connText}): ${kindText}`,
    `${ev.templates} fresh template${ev.templates === 1 ? "" : "s"}` +
      (ev.clean_jobs > 0 ? `, ${ev.clean_jobs} clean_jobs` : "") +
      (ev.empty_only ? " (empty templates only)" : ""),
  ];
  if (ev.timed && ev.max_lag_ms !== null) {
    const lagStr =
      ev.min_lag_ms !== null && ev.min_lag_ms !== ev.max_lag_ms
        ? `${formatLagExact(ev.min_lag_ms)} to ${formatLagExact(ev.max_lag_ms)} (span ${formatLag(ev.span_ms)})`
        : formatLagExact(ev.max_lag_ms);
    parts.push(`Lag: ${lagStr} (threshold ≥ ${formatLag(lagThresholdMs)} for cross-connection old-tip lag)`);
  } else {
    parts.push("Lag: untimed (observed on a VPN connection; receive times include a tunnel and are never compared)");
  }
  return parts.join("\n");
}

/** Shape API payload into sorted, optionally filtered rows plus display flags. */
export function shapeTipDisagreement(
  data: TipDisagreement,
  sort: Sort,
  showQuiet: boolean,
): ShapedTipDisagreement {
  const allRows: ShapedPoolRow[] = data.pools.map((p) => ({
    ...p,
    observedSpans: observedSpans(data.from_height, data.to_height, p.missing_heights),
  }));

  const byName = (a: ShapedPoolRow, b: ShapedPoolRow) => a.pool.localeCompare(b.pool);
  allRows.sort(
    sort === "lag"
      ? (a, b) => (b.max_lag_ms ?? -1) - (a.max_lag_ms ?? -1) || b.affected_heights - a.affected_heights || byName(a, b)
      : sort === "pool"
        ? byName
        : (a, b) =>
            b.affected_heights - a.affected_heights ||
            (b.max_lag_ms ?? -1) - (a.max_lag_ms ?? -1) ||
            b.timed_conns - a.timed_conns ||
            byName(a, b),
  );

  const affected = allRows.filter((r) => r.affected_heights > 0);
  const rows = showQuiet ? allRows : affected;
  const hiddenQuiet = showQuiet ? 0 : allRows.length - affected.length;

  let anyReversions = false;
  let anyOldTip = false;
  let anyStaleParent = false;
  let anyUntimedVpn = false;
  let anyTimedLag = false;
  let totalAffectedEvents = 0;

  for (const r of allRows) {
    if (r.max_lag_ms !== null) anyTimedLag = true;
    for (const ev of r.events) {
      totalAffectedEvents++;
      if (ev.kind === "reversion") anyReversions = true;
      else if (ev.kind === "old_tip") anyOldTip = true;
      else if (ev.kind === "stale_parent") anyStaleParent = true;
      if (!ev.timed) anyUntimedVpn = true;
    }
  }

  return {
    rows,
    hiddenQuiet,
    anyDisagreements: totalAffectedEvents > 0,
    anyTimedLag,
    anyReversions,
    anyOldTip,
    anyStaleParent,
    anyUntimedVpn,
    totalAffectedEvents,
  };
}
