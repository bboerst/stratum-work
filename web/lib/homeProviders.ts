/**
 * The Template providers tile on the redesign's Home (#478; mockup docs/design/redesign/home-simple-2.html): one
 * stacked bar per difficulty epoch, from the /api/template-providers columns (lib/templateProviders.ts). Pure,
 * unit-tested in lib/__tests__/homeProviders.test.ts; docs/methodology.md, "Template providers on Home".
 *
 *   band            a provider is one band per base name: "AntPool +2" (a group whose templates three pools pay) and
 *                   "AntPool" are the AntPool band.
 *   not collected   a block "not on our feeds" (none of our feeds pays its pool) is drawn in the band of the provider
 *                   whose payers include the pool it paid, in that epoch; else in a band of the pool's own name.
 *                   Hatched: we didn't collect its template, so who built it is the pool it paid, not a measured
 *                   provider.
 *   bands kept      every band with more than 1% of all blocks over the whole history shown, in a fixed order (most
 *                   blocks first, at the bottom); everything else one "others" band. Bottom to top: those bands,
 *                   others, several providers, unidentified, miner-built.
 *   count           per column, the fewest modelled operators above half (lib/cooperate.ts coalition, its k50).
 */
import { coalition, countText, marginText, rangeReason, type Coalition } from "./cooperate";
import {
  EPOCH_BLOCKS,
  FEED_LOSS_MIN_BLOCKS,
  FEED_LOSS_MIN_EPOCH_BLOCKS,
  FEED_LOSS_MIN_SHARE,
  FEED_LOSS_WIDEN_MIN_SHARE,
  NOT_ON_FEEDS,
  SEVERAL_PROVIDERS,
  UNIDENTIFIED,
  type GroupColumn,
  type TemplateGroup,
} from "./templateProviders";

/** A band's share of all blocks shown, above which it keeps its own band. */
export const BAND_MIN_SHARE = 0.01;
export const OTHERS = "others";
export const MINER_BUILT = "miner-built";

/** "AntPool +2" → "AntPool". */
export const baseName = (name: string) => name.replace(/ \+\d+$/, "");

export interface Segment {
  band: string;
  kind: "provider" | "others" | "several" | "unidentified" | "miner";
  n: number;
  /** Blocks whose template we didn't collect (credited to the pool they paid): drawn hatched. */
  notCollected: boolean;
}

export interface FeedLossEvent {
  /** Pool name that stopped appearing on our feeds. */
  pool: string;
  /** Blocks paying this pool filed under "not on our feeds" in this epoch. */
  blocks: number;
  /** Block share of this epoch (percent, 0..100). */
  share: number;
  /** Exact first block height after the last counted template paying this pool, when known from the API. */
  sinceHeight: number | null;
  /** First height of the epoch where the pool stopped appearing (fallback when `sinceHeight` is null). */
  fromEpochHeight: number;
  /** True on the boundary epoch where the pool stopped appearing (collected in the immediately preceding epoch). */
  transition: boolean;
  /**
   * True when leaving this pool uncollected (alone, or jointly with other dropped pools in the epoch) actually
   * widened the epoch's displayed > 1/2 or > 1/3 coalition range (`lo` decreased or `hi` increased) compared with
   * giving the dropped pool(s) back their own producer units.
   */
  widensRange: boolean;
}

export interface ProviderColumn {
  label: string;          // the epoch's first height ("977,760")
  title: string;          // its heights (and dates) from the API, for the hover
  tot: number;
  k: number | null;       // fewest operator units above half (point count)
  /** Displayed > 1/2 count or range ("3" or "2–3"). */
  kLabel: string;
  /** Full operator-level coalition metrics (> 1/3, > 1/2, ranges, margin, proven coverage). */
  coalition: Coalition;
  segments: Segment[];    // bottom up
  /** Previously-collected major pools missing from our feeds in this epoch (sorted by blocks descending). */
  feedLosses: FeedLossEvent[];
  /** True when at least one previously-collected major pool transitions off our feeds at this epoch boundary. */
  feedLossBreak: boolean;
  /** The API's column, for the hover's detail (segmentInfo). */
  src: GroupColumn;
}

export interface ProviderChart {
  /** The kept provider bands, bottom up (largest over all columns first). */
  bands: string[];
  columns: ProviderColumn[];
}

/**
 * Which band each paid pool belongs to in an epoch: the first producer group whose `payers` (pools paid by its
 * collected feeds' templates) include that pool. Maps `g.payers` only — never `g.pools` — so an uncollected pool that
 * happens to have an exact-match block credited to another provider keeps its own band instead of folding into that
 * unrelated provider.
 */
function bandOfPoolOf(groups: readonly TemplateGroup[]): Map<string, string> {
  const bandOfPool = new Map<string, string>();
  for (const g of groups) {
    if (g.kind !== "producer") continue;
    const b = baseName(g.name);
    for (const p of g.payers) if (!bandOfPool.has(p)) bandOfPool.set(p, b);
  }
  return bandOfPool;
}

/** Per column: each band's collected and not-collected blocks, plus unidentified and miner-built. */
function columnCounts(col: GroupColumn) {
  const got = new Map<string, number>(), missed = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, n: number) => { if (n > 0) m.set(k, (m.get(k) ?? 0) + n); };
  const bandOfPool = bandOfPoolOf(col.groups);
  let unidentified = 0, several = 0, miner = 0;
  for (const g of col.groups) {
    if (g.kind !== "producer") continue;
    add(got, baseName(g.name), g.n);
  }
  for (const g of col.groups) {
    if (g.kind === "miner") miner += g.n;
    else if (g.kind === "other" && g.name === UNIDENTIFIED) unidentified += g.n;
    else if (g.kind === "other" && g.name === SEVERAL_PROVIDERS) several += g.n;
    else if (g.kind === "other") {
      // not on our feeds: by the pool each block paid; any block the list doesn't name stays unidentified
      let listed = 0;
      for (const [pool, n] of g.via) { add(missed, bandOfPool.get(pool) ?? pool, n); listed += n; }
      if (g.name !== NOT_ON_FEEDS || g.n > listed) unidentified += Math.max(0, g.n - listed);
    }
  }
  return { got, missed, several, unidentified, miner };
}

/**
 * Counterfactual check: compare the epoch's actual coalition ranges (`base`) against giving `dropped` pools back
 * their own collected producer units (`placed`). Returns whether leaving `dropped` in "not on our feeds" actually
 * widened the displayed > 1/2 range (`lo` decreased or `hi` increased), the > 1/3 range, or either.
 */
function rangeWidenedBy(
  col: GroupColumn,
  base: Coalition,
  dropped: readonly [string, number][],
): { k50: boolean; k33: boolean; any: boolean } {
  if (dropped.length === 0) return { k50: false, k33: false, any: false };
  const dropSet = new Set(dropped.map(([p]) => p));
  const dropTotal = dropped.reduce((s, [, n]) => s + n, 0);
  let maxOp = col.groups.reduce((m, g) => (g.kind === "producer" && typeof g.op === "number" ? Math.max(m, g.op) : m), -1);
  const nextGroups: TemplateGroup[] = [];
  for (const g of col.groups) {
    if (g.kind === "other" && g.name === NOT_ON_FEEDS) {
      const remVia = g.via.filter(([p]) => !dropSet.has(p));
      const remN = Math.max(0, g.n - dropTotal);
      if (remN > 0) nextGroups.push({ ...g, n: remN, via: remVia });
    } else {
      nextGroups.push(g);
    }
  }
  const useOp = maxOp >= 0;
  for (const [pool, blocks] of dropped) {
    nextGroups.push({
      name: pool,
      n: blocks,
      colour: "",
      hatched: false,
      pools: [pool],
      payers: [pool],
      feeds: [],
      kind: "producer",
      creators: [],
      via: [],
      ...(useOp ? { op: ++maxOp } : {}),
    });
  }
  const placed = coalition({ ...col, groups: nextGroups });
  const widened = (b: { lo: number | null; hi: number | null }, p: { lo: number | null; hi: number | null }) =>
    b.lo !== null && b.hi !== null && p.lo !== null && p.hi !== null && (b.lo < p.lo || b.hi > p.hi);
  const k50 = widened(base.k50, placed.k50);
  const k33 = widened(base.k33, placed.k33);
  return { k50, k33, any: k50 || k33 };
}

/**
 * Generic, data-driven feed-loss detection over epoch columns (oldest first): flags any previously-collected pool that
 * has zero collected feeds in an epoch, appears in "not on our feeds" with at least FEED_LOSS_MIN_BLOCKS blocks in an
 * epoch of at least FEED_LOSS_MIN_EPOCH_BLOCKS blocks, and either accounts for >= FEED_LOSS_MIN_SHARE (10%) of epoch
 * blocks or >= FEED_LOSS_WIDEN_MIN_SHARE (5%) while widening the epoch's >1/2 coalition range.
 */
function detectFeedLosses(epochs: readonly GroupColumn[], coalitions: readonly Coalition[]): FeedLossEvent[][] {
  const everCollected = new Set<string>();
  let prevCollected = new Set<string>();
  let prevEpochNo: number | null = null;
  const firstDroppedEpochStart = new Map<string, number>();

  return epochs.map((col, i) => {
    const start = columnStart(col.label)!;
    const curEpochNo = Math.floor(start / EPOCH_BLOCKS);
    const curCollected = new Set<string>();
    for (const g of col.groups) {
      if (g.kind !== "producer") continue;
      for (const p of g.payers) {
        curCollected.add(p);
        firstDroppedEpochStart.delete(p);
      }
    }

    const candidates: FeedLossEvent[] = [];
    if (col.tot >= FEED_LOSS_MIN_EPOCH_BLOCKS) {
      const uncollectedByPool = new Map<string, number>();
      for (const g of col.groups) {
        if (g.kind !== "other" || g.name !== NOT_ON_FEEDS) continue;
        for (const [pool, n] of g.via) {
          if (n > 0) uncollectedByPool.set(pool, (uncollectedByPool.get(pool) ?? 0) + n);
        }
      }
      for (const [pool, blocks] of uncollectedByPool) {
        if (curCollected.has(pool)) continue;
        const sinceRaw = col.uncollected_since?.[pool];
        const sinceHeight = typeof sinceRaw === "number" && Number.isFinite(sinceRaw) ? sinceRaw : null;
        if (!everCollected.has(pool) && sinceHeight === null) continue;
        if (!firstDroppedEpochStart.has(pool)) firstDroppedEpochStart.set(pool, start);
        if (blocks < FEED_LOSS_MIN_BLOCKS) continue;
        const shareFrac = blocks / col.tot;
        if (shareFrac < FEED_LOSS_WIDEN_MIN_SHARE) continue;
        let transition = false;
        if (i > 0) {
          if (sinceHeight !== null && prevEpochNo !== null) {
            const lastSeenEpoch = Math.floor((sinceHeight - 1) / EPOCH_BLOCKS);
            transition = lastSeenEpoch === prevEpochNo || prevCollected.has(pool);
          } else {
            transition = prevCollected.has(pool);
          }
        }
        candidates.push({
          pool,
          blocks,
          share: shareFrac * 100,
          sinceHeight,
          fromEpochHeight: firstDroppedEpochStart.get(pool) ?? start,
          transition,
          widensRange: false,
        });
      }
    }

    const co = coalitions[i];
    const kept: FeedLossEvent[] = [];
    const borderline: FeedLossEvent[] = [];
    for (const cand of candidates) {
      const ind = rangeWidenedBy(col, co, [[cand.pool, cand.blocks]]);
      if (cand.blocks / col.tot >= FEED_LOSS_MIN_SHARE) {
        kept.push({ ...cand, widensRange: ind.any });
      } else if (ind.k50) {
        kept.push({ ...cand, widensRange: true });
      } else {
        borderline.push(cand);
      }
    }
    if (borderline.length > 1 && rangeWidenedBy(col, co, borderline.map(b => [b.pool, b.blocks])).k50) {
      kept.push(...borderline.map(b => ({ ...b, widensRange: true })));
    }
    // If multiple kept losses didn't individually change the range (e.g. two >=10% drops where either alone suffices
    // to keep the range open), check whether they widened > 1/2 or > 1/3 jointly.
    if (kept.length > 1 && !kept.some(e => e.widensRange) && rangeWidenedBy(col, co, kept.map(k => [k.pool, k.blocks])).any) {
      for (const e of kept) e.widensRange = true;
    }
    kept.sort((a, b) => b.blocks - a.blocks || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));

    prevCollected = curCollected;
    prevEpochNo = curEpochNo;
    for (const p of curCollected) everCollected.add(p);
    return kept;
  });
}

/** The chart from the API's epoch columns (any non-epoch column is left out), oldest first. */
export function providerChart(columns: readonly GroupColumn[]): ProviderChart {
  const epochs = columns.filter(c => columnStart(c.label) !== null);
  const counts = epochs.map(columnCounts);
  const coalitions = epochs.map(col => coalition(col));
  const lossesByEpoch = detectFeedLosses(epochs, coalitions);
  const total = epochs.reduce((s, c) => s + c.tot, 0);
  const byBand = new Map<string, number>();
  for (const c of counts) for (const m of [c.got, c.missed]) for (const [b, n] of m) byBand.set(b, (byBand.get(b) ?? 0) + n);
  const bands = [...byBand].filter(([, n]) => total > 0 && n / total > BAND_MIN_SHARE)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([b]) => b);
  const kept = new Set(bands);
  const out = epochs.map((col, i): ProviderColumn => {
    const { got, missed, several, unidentified, miner } = counts[i];
    const segments: Segment[] = [];
    const push = (band: string, kind: Segment["kind"], n: number, notCollected: boolean) => { if (n > 0) segments.push({ band, kind, n, notCollected }); };
    for (const b of bands) { push(b, "provider", got.get(b) ?? 0, false); push(b, "provider", missed.get(b) ?? 0, true); }
    const rest = (m: Map<string, number>) => [...m].filter(([b]) => !kept.has(b)).reduce((s, [, n]) => s + n, 0);
    push(OTHERS, "others", rest(got), false);
    push(OTHERS, "others", rest(missed), true);
    push(SEVERAL_PROVIDERS, "several", several, false);
    push(UNIDENTIFIED, "unidentified", unidentified, false);
    push(MINER_BUILT, "miner", miner, false);
    const co = coalitions[i];
    const feedLosses = lossesByEpoch[i];
    const feedLossBreak = feedLosses.some(fl => fl.transition);
    return { label: col.label, title: col.title, tot: col.tot, k: co.k, kLabel: countText(co.k50), coalition: co, segments, feedLosses, feedLossBreak, src: col };
  });
  return { bands, columns: out };
}

/** The first height of an epoch column's label ("977,760" → 977760); null if it doesn't parse. */
export function columnStart(label: string): number | null {
  const n = Number(label.replace(/,/g, ""));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * A pool's share of blocks (percent) in the epoch holding `height`, from that epoch's column: the pool's blocks in its
 * provider groups (pool_n), plus the blocks paying it whose template we didn't collect, or that a miner built (via).
 * null when no column covers the height, or the column can't say (an older answer without pool_n, for a group of
 * several pools).
 */
export function poolShareAt(columns: readonly GroupColumn[], height: number, pool: string): number | null {
  const col = columns.find(c => {
    const s = columnStart(c.label);
    return s !== null && height >= s && height < s + 2016;
  });
  if (!col || col.tot <= 0) return null;
  let n = 0;
  for (const g of col.groups) {
    if (g.kind === "producer") {
      const i = g.pools.indexOf(pool);
      if (i < 0) continue;
      if (g.pool_n) n += g.pool_n[i] ?? 0;
      else if (g.pools.length === 1) n += g.n;
      else return null;
    } else {
      for (const [p, c] of g.via) if (p === pool) n += c;
    }
  }
  return (n / col.tot) * 100;
}

// --- the hover ------------------------------------------------------------------------------------------------------

/** What a segment's hover says: who it is, how much of the epoch, how that moved, and who is in it. */
export interface SegmentInfo {
  name: string;
  kind: Segment["kind"];
  notCollected: boolean;
  n: number;
  tot: number;
  /** Percent of the epoch's blocks. */
  share: number;
  /** Change in percentage points from the epoch before, for the band as a whole (collected and not); null for the first. */
  delta: number | null;
  /** The pools whose blocks are in it, with their blocks, most first (for a provider: the pools its templates paid). */
  pools: [string, number][];
  /** The feeds it served templates to (providers only). */
  feeds: string[];
  /** For miner-built: the template creators, most blocks first. */
  creators: [string, number][];
  /** The epoch: its number, dates, point count (> 1/2), and full coalition summary. */
  epoch: number | null;
  dates: string;
  k: number | null;
  coalition: Coalition;
  /** Feed-loss events affecting this epoch (empty when none). */
  feedLosses: FeedLossEvent[];
  /** Subset of `feedLosses` whose blocks sit inside this hovered hatched segment (empty on collected segments). */
  segmentFeedLosses: FeedLossEvent[];
}

const byCount = (m: Map<string, number>): [string, number][] => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

/** A band's share (percent) of a column, collected and not collected together. */
function bandShare(c: ProviderColumn, band: string): number {
  const n = c.segments.filter(s => s.band === band).reduce((a, s) => a + s.n, 0);
  return c.tot > 0 ? (n / c.tot) * 100 : 0;
}

/** "2026-12-12 to 2026-12-16" in a column's title → "Dec 12 – Dec 16, 2026"; "" when the title has no dates. */
export function shortDates(title: string): string {
  const m = /(\d{4})-(\d{2})-(\d{2}) to (\d{4})-(\d{2})-(\d{2})$/.exec(title);
  if (!m) return "";
  const mon = (x: string) => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(x) - 1];
  const a = `${mon(m[2])} ${Number(m[3])}`, b = `${mon(m[5])} ${Number(m[6])}`;
  return m[1] === m[4] ? `${a} – ${b}, ${m[4]}` : `${a}, ${m[1]} – ${b}, ${m[4]}`;
}

/** The hover of column i's segment j, from the API's groups: null if there is no such segment. */
export function segmentInfo(chart: ProviderChart, i: number, j: number): SegmentInfo | null {
  const c = chart.columns[i], seg = c?.segments[j];
  if (!seg) return null;
  const kept = new Set(chart.bands);
  // the bands a producer group and a not-collected pool are drawn in (as columnCounts assigns them)
  const bandOfPool = bandOfPoolOf(c.src.groups);
  const shown = (b: string) => (kept.has(b) ? b : OTHERS);
  const pools = new Map<string, number>();
  const feeds = new Set<string>();
  let creators: [string, number][] = [];
  const add = (p: string, n: number) => { if (n > 0) pools.set(p, (pools.get(p) ?? 0) + n); };
  for (const g of c.src.groups) {
    if (g.kind === "producer" && !seg.notCollected && (seg.kind === "provider" || seg.kind === "others") && shown(baseName(g.name)) === seg.band) {
      if (seg.kind === "others") add(g.name, g.n);
      else {
        g.pools.forEach((p, x) => add(p, g.pool_n?.[x] ?? (g.pools.length === 1 ? g.n : 0)));
        g.feeds.forEach(f => feeds.add(f));
      }
    } else if (g.kind === "other" && g.name === SEVERAL_PROVIDERS && seg.kind === "several") {
      for (const [p, n] of g.via) add(p, n);
    } else if (g.kind === "other" && g.name !== UNIDENTIFIED && g.name !== SEVERAL_PROVIDERS && seg.notCollected) {
      for (const [p, n] of g.via) if (shown(bandOfPool.get(p) ?? p) === seg.band) add(p, n);
    } else if (g.kind === "miner" && seg.kind === "miner") {
      for (const [p, n] of g.via) add(p, n);
      creators = g.creators;
    }
  }
  const first = columnStart(c.label);
  const prev = chart.columns[i - 1];
  const share = c.tot > 0 ? (seg.n / c.tot) * 100 : 0;
  const poolEntries = byCount(pools);
  const segPools = new Set(poolEntries.map(([p]) => p));
  const segmentFeedLosses = seg.notCollected ? c.feedLosses.filter(fl => segPools.has(fl.pool)) : [];
  return {
    name: seg.kind === "miner" ? "Miner-built templates" : seg.kind === "unidentified" ? "Unidentified pool" : seg.kind === "several" ? "Several providers" : seg.kind === "others" ? "Other providers" : seg.band,
    kind: seg.kind,
    notCollected: seg.notCollected,
    n: seg.n,
    tot: c.tot,
    share,
    delta: prev ? bandShare(c, seg.band) - bandShare(prev, seg.band) : null,
    pools: poolEntries,
    feeds: [...feeds].sort(),
    creators,
    epoch: first !== null ? Math.floor(first / 2016) : null,
    dates: shortDates(c.title),
    k: c.k,
    coalition: c.coalition,
    feedLosses: c.feedLosses,
    segmentFeedLosses,
  };
}

const fmtHeight = (h: number) => h.toLocaleString("en-US");

/** "<Pool> not on our feeds since block <H>", or "from block <epochStart>" when only epoch-level data is available. */
export function feedLossPhrase(ev: Pick<FeedLossEvent, "pool" | "sinceHeight" | "fromEpochHeight">): string {
  return ev.sinceHeight !== null
    ? `${ev.pool} not on our feeds since block ${fmtHeight(ev.sinceHeight)}`
    : `${ev.pool} not on our feeds from block ${fmtHeight(ev.fromEpochHeight)}`;
}

/** Plain-words collection-gap note for hovers, tooltips, and epoch summaries; empty string when there are no losses. */
export function feedLossNote(
  events: readonly Pick<FeedLossEvent, "pool" | "sinceHeight" | "fromEpochHeight" | "widensRange">[],
): string {
  if (events.length === 0) return "";
  const list = events.map(feedLossPhrase).join("; ");
  return events.some(e => e.widensRange)
    ? `${list} — collection gap widens the range without a change on Bitcoin`
    : `${list} — collection gap, not a change on Bitcoin`;
}

const fmtShare = (n: number, tot: number): string => {
  if (tot <= 0 || n <= 0) return "0%";
  const p = (n / tot) * 100;
  return p < 0.05 ? "<0.1%" : `${p >= 99.95 ? "100" : p.toFixed(1)}%`;
};

/** Hover/tap tooltip for an epoch's coalition count above the chart column (pure, unit-tested). */
export function coalitionTipText(col: Pick<ProviderColumn, "title" | "coalition"> & Partial<Pick<ProviderColumn, "feedLosses">>): string {
  const c = col.coalition;
  const lines: string[] = [col.title];
  if (c.k50.k !== null) {
    const m50 = marginText(c.k50, c.tot, "50%");
    const u50 = c.k50.k === 1 && c.k50.lo === c.k50.hi ? "operator" : "operators";
    lines.push(`> 1/2: ${countText(c.k50)} ${u50}${m50 ? ` (${m50})` : ""}`);
  }
  if (c.k33.k !== null) {
    const m33 = marginText(c.k33, c.tot, "33.3%");
    const u33 = c.k33.k === 1 && c.k33.lo === c.k33.hi ? "operator" : "operators";
    lines.push(`> 1/3: ${countText(c.k33)} ${u33}${m33 ? ` (${m33})` : ""}`);
  }
  const why = rangeReason(c.k50, c.partialPairs);
  if (why) lines.push(why);
  if (col.feedLosses && col.feedLosses.length > 0) {
    lines.push(feedLossNote(col.feedLosses));
  }
  const unplaced = c.notCollected + c.several + c.unidentified;
  if (c.proven !== null) {
    const parts = [`${fmtShare(c.proven, c.tot)} proven by exact template match`];
    if (c.tiebreak && c.tiebreak > 0) parts.push(`${fmtShare(c.tiebreak, c.tot)} multi-match tiebreak`);
    if (c.byName && c.byName > 0) parts.push(`${fmtShare(c.byName, c.tot)} by pool name`);
    if (unplaced > 0) parts.push(`${fmtShare(unplaced, c.tot)} unplaced`);
    lines.push(parts.join(" · "));
    if (c.k50.provenLo !== null && c.k50.provenHi !== null) {
      lines.push(`If unproven blocks move: ${c.k50.provenLo}–${c.k50.provenHi} for > 1/2`);
    }
  } else if (unplaced > 0) {
    lines.push(`${fmtShare(unplaced, c.tot)} unplaced`);
  }
  lines.push("Modelled: providers paying the same identified pool count as one operator.");
  return lines.join("\n");
}

/**
 * Place a hover tooltip of size tipW × tipH beside pointer (x, y) inside a chart box of size w × h, clamped so it
 * never crosses any edge of the box (over the chain above, the table below, or off either side).
 */
export function placeTip(x: number, y: number, tipW: number, tipH: number, w: number, h: number, gap = 14): { left: number; top: number } {
  const maxL = Math.max(0, w - tipW);
  const maxT = Math.max(0, h - tipH);
  const left = x + gap + tipW <= w
    ? x + gap
    : x - gap - tipW >= 0
      ? x - gap - tipW
      : Math.max(0, Math.min(maxL, x - tipW / 2));
  const top = Math.max(0, Math.min(maxT, y - tipH / 2));
  return { left, top };
}
