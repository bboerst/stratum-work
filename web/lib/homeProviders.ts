/**
 * The Template providers tile on the redesign's Home (#478; mockup docs/design/redesign/home-simple-2.html): one
 * stacked bar per difficulty epoch, from the /api/template-providers columns (lib/templateProviders.ts). Pure,
 * unit-tested in lib/__tests__/homeProviders.test.ts; docs/methodology.md, "Template providers on Home".
 *
 *   band            a provider is one band per base name: "AntPool +2" (a group whose templates three pools pay) and
 *                   "AntPool" are the AntPool band.
 *   not collected   a block "not on our feeds" (none of our feeds pays its pool) is drawn in the band of the provider
 *                   whose pools or payers include the pool it paid, in that epoch; else in a band of the pool's own
 *                   name. Hatched: we didn't collect its template, so who built it is the pool it paid, not a
 *                   measured provider.
 *   bands kept      every band with more than 1% of all blocks over the whole history shown, in a fixed order (most
 *                   blocks first, at the bottom); everything else one "others" band. Bottom to top: those bands,
 *                   others, several providers, unidentified, miner-built.
 *   count           per column, the fewest modelled operators above half (lib/cooperate.ts coalition, its k50).
 */
import { coalition, countText, marginText, rangeReason, type Coalition } from "./cooperate";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED, type GroupColumn } from "./templateProviders";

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
  /** The API's column, for the hover's detail (segmentInfo). */
  src: GroupColumn;
}

export interface ProviderChart {
  /** The kept provider bands, bottom up (largest over all columns first). */
  bands: string[];
  columns: ProviderColumn[];
}

/** Per column: each band's collected and not-collected blocks, plus unidentified and miner-built. */
function columnCounts(col: GroupColumn) {
  const got = new Map<string, number>(), missed = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, n: number) => { if (n > 0) m.set(k, (m.get(k) ?? 0) + n); };
  // which band a pool belongs to in this epoch: the provider group listing it among its pools or payers
  const bandOfPool = new Map<string, string>();
  let unidentified = 0, several = 0, miner = 0;
  for (const g of col.groups) {
    if (g.kind !== "producer") continue;
    const b = baseName(g.name);
    add(got, b, g.n);
    for (const p of [...g.pools, ...g.payers]) if (!bandOfPool.has(p)) bandOfPool.set(p, b);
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

/** The chart from the API's epoch columns (any non-epoch column is left out), oldest first. */
export function providerChart(columns: readonly GroupColumn[]): ProviderChart {
  const epochs = columns.filter(c => columnStart(c.label) !== null);
  const counts = epochs.map(columnCounts);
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
    const co = coalition(col);
    return { label: col.label, title: col.title, tot: col.tot, k: co.k, kLabel: countText(co.k50), coalition: co, segments, src: col };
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
  const bandOfPool = new Map<string, string>();
  for (const g of c.src.groups) if (g.kind === "producer") for (const p of [...g.pools, ...g.payers]) if (!bandOfPool.has(p)) bandOfPool.set(p, baseName(g.name));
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
  return {
    name: seg.kind === "miner" ? "Miner-built templates" : seg.kind === "unidentified" ? "Unidentified pool" : seg.kind === "several" ? "Several providers" : seg.kind === "others" ? "Other providers" : seg.band,
    kind: seg.kind,
    notCollected: seg.notCollected,
    n: seg.n,
    tot: c.tot,
    share,
    delta: prev ? bandShare(c, seg.band) - bandShare(prev, seg.band) : null,
    pools: byCount(pools),
    feeds: [...feeds].sort(),
    creators,
    epoch: first !== null ? Math.floor(first / 2016) : null,
    dates: shortDates(c.title),
    k: c.k,
    coalition: c.coalition,
  };
}

const fmtShare = (n: number, tot: number): string => {
  if (tot <= 0 || n <= 0) return "0%";
  const p = (n / tot) * 100;
  return p < 0.05 ? "<0.1%" : `${p >= 99.95 ? "100" : p.toFixed(1)}%`;
};

/** Hover/tap tooltip for an epoch's coalition count above the chart column (pure, unit-tested). */
export function coalitionTipText(col: Pick<ProviderColumn, "title" | "coalition">): string {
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
