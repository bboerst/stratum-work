/**
 * Compact relative ages for live/candidate work on Home (#324): pure formatting, quiet-feed detection, and pause
 * freezing. Unit-tested in lib/__tests__/relativeAge.test.ts.
 */

/** A live feed (or candidate block) with no new template for this long stands out as quiet. */
export const QUIET_FEED_MS = 120_000;

const isValidMs = (ms: number | null | undefined): ms is number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0;

/** Compact relative age ("now", "3s", "42s", "2m", "1h", "2d"), or "–" when unknown. */
export function formatUpdatedAge(atMs: number | null | undefined, nowMs: number | null): string {
  if (!isValidMs(atMs) || nowMs === null || !Number.isFinite(nowMs)) return "–";
  const s = Math.floor(Math.max(0, nowMs - atMs) / 1000);
  if (s < 1) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** True when a feed or candidate block has received no template for at least `thresholdMs`. */
export function isQuietFeed(atMs: number | null | undefined, nowMs: number | null, thresholdMs = QUIET_FEED_MS): boolean {
  if (!isValidMs(atMs) || nowMs === null || !Number.isFinite(nowMs)) return false;
  return nowMs - atMs >= thresholdMs;
}

/** Clock time used for relative ages: frozen at `pausedAtMs` while paused, otherwise `liveNowMs`. */
export function effectiveClockNow(liveNowMs: number | null, pausedAtMs: number | null): number | null {
  return pausedAtMs !== null && Number.isFinite(pausedAtMs) ? pausedAtMs : liveNowMs;
}

/** Accessible / hover description of how long ago the latest template arrived. */
export function formatUpdatedTitle(
  atMs: number | null | undefined,
  nowMs: number | null,
  opts?: { paused?: boolean; thresholdMs?: number },
): string {
  const paused = Boolean(opts?.paused);
  if (!isValidMs(atMs) || nowMs === null || !Number.isFinite(nowMs)) {
    return paused ? "Paused · no template received yet" : "No template received yet";
  }
  const age = formatUpdatedAge(atMs, nowMs);
  const quiet = isQuietFeed(atMs, nowMs, opts?.thresholdMs);
  const when = age === "now" ? "updated just now" : `updated ${age} ago`;
  if (paused) return quiet ? `Paused · ${when} (quiet)` : `Paused · ${when}`;
  const cap = when[0].toUpperCase() + when.slice(1);
  return quiet ? `${cap} (quiet)` : cap;
}

export interface AgeCellState {
  text: string;
  title: string;
  ariaLabel: string;
  /** The row's newest template is quiet (no feed in the row sent one recently). */
  quiet: boolean;
  /** The row's newest template is fresh, but at least one other feed in the row is quiet. */
  partialQuiet: boolean;
  paused: boolean;
}

/** Display state for one pool row's "updated" cell (handles pause freezing and quiet-feed flags). */
export function ageCellState(params: {
  latest: number;
  oldest: number;
  feedCount: number;
  liveNow: number | null;
  pausedAt: number | null;
  paused?: boolean;
  thresholdMs?: number;
}): AgeCellState {
  const paused = Boolean(params.paused || params.pausedAt !== null);
  const now = effectiveClockNow(params.liveNow, params.pausedAt);
  const text = formatUpdatedAge(params.latest, now);
  const quiet = isQuietFeed(params.latest, now, params.thresholdMs);
  const partialQuiet = !quiet && params.feedCount > 1 && isQuietFeed(params.oldest, now, params.thresholdMs);
  const base = formatUpdatedTitle(params.latest, now, { paused, thresholdMs: params.thresholdMs });
  const title = partialQuiet
    ? `${base} · oldest feed ${formatUpdatedAge(params.oldest, now)} ago (quiet)`
    : base;
  return { text, title, ariaLabel: title, quiet, partialQuiet, paused };
}

/** Maximum valid positive finite timestamp in ms, or null if none. */
export function latestTimestampMs(values: Iterable<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (isValidMs(v) && (best === null || v > best)) best = v;
  }
  return best;
}
