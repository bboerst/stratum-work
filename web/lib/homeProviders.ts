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
 *                   others, unidentified, miner-built.
 *   count           per column, the fewest providers above half (lib/cooperate.ts coalition, its k).
 */
import { coalition } from "./cooperate";
import { NOT_ON_FEEDS, UNIDENTIFIED, type GroupColumn } from "./templateProviders";

/** A band's share of all blocks shown, above which it keeps its own band. */
export const BAND_MIN_SHARE = 0.01;
export const OTHERS = "others";
export const MINER_BUILT = "miner-built";

/** "AntPool +2" → "AntPool". */
export const baseName = (name: string) => name.replace(/ \+\d+$/, "");

export interface Segment {
  band: string;
  kind: "provider" | "others" | "unidentified" | "miner";
  n: number;
  /** Blocks whose template we didn't collect (credited to the pool they paid): drawn hatched. */
  notCollected: boolean;
}

export interface ProviderColumn {
  label: string;          // the epoch's first height ("977,760")
  title: string;          // its heights (and dates) from the API, for the hover
  tot: number;
  k: number | null;       // fewest providers above half
  segments: Segment[];    // bottom up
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
  let unidentified = 0, miner = 0;
  for (const g of col.groups) {
    if (g.kind !== "producer") continue;
    const b = baseName(g.name);
    add(got, b, g.n);
    for (const p of [...g.pools, ...g.payers]) if (!bandOfPool.has(p)) bandOfPool.set(p, b);
  }
  for (const g of col.groups) {
    if (g.kind === "miner") miner += g.n;
    else if (g.kind === "other" && g.name === UNIDENTIFIED) unidentified += g.n;
    else if (g.kind === "other") {
      // not on our feeds: by the pool each block paid; any block the list doesn't name stays unidentified
      let listed = 0;
      for (const [pool, n] of g.via) { add(missed, bandOfPool.get(pool) ?? pool, n); listed += n; }
      if (g.name !== NOT_ON_FEEDS || g.n > listed) unidentified += Math.max(0, g.n - listed);
    }
  }
  return { got, missed, unidentified, miner };
}

/** The chart from the API's epoch columns (any "now" column is left out), oldest first. */
export function providerChart(columns: readonly GroupColumn[]): ProviderChart {
  const epochs = columns.filter(c => c.label !== "now");
  const counts = epochs.map(columnCounts);
  const total = epochs.reduce((s, c) => s + c.tot, 0);
  const byBand = new Map<string, number>();
  for (const c of counts) for (const m of [c.got, c.missed]) for (const [b, n] of m) byBand.set(b, (byBand.get(b) ?? 0) + n);
  const bands = [...byBand].filter(([, n]) => total > 0 && n / total > BAND_MIN_SHARE)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([b]) => b);
  const kept = new Set(bands);
  const out = epochs.map((col, i): ProviderColumn => {
    const { got, missed, unidentified, miner } = counts[i];
    const segments: Segment[] = [];
    const push = (band: string, kind: Segment["kind"], n: number, notCollected: boolean) => { if (n > 0) segments.push({ band, kind, n, notCollected }); };
    for (const b of bands) { push(b, "provider", got.get(b) ?? 0, false); push(b, "provider", missed.get(b) ?? 0, true); }
    const rest = (m: Map<string, number>) => [...m].filter(([b]) => !kept.has(b)).reduce((s, [, n]) => s + n, 0);
    push(OTHERS, "others", rest(got), false);
    push(OTHERS, "others", rest(missed), true);
    push(UNIDENTIFIED, "unidentified", unidentified, false);
    push(MINER_BUILT, "miner", miner, false);
    return { label: col.label, title: col.title, tot: col.tot, k: coalition(col).k, segments };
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
    const s = c.label === "now" ? null : columnStart(c.label);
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
