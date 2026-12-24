/**
 * Per-feed foreign-coinbase filter (#502; docs/methodology.md, "Share of blocks", "The live templates table",
 * "Pool clocks"). Pure, unit-tested in lib/__tests__/foreignCoinbase.test.ts.
 *
 * A feed can occasionally receive templates whose coinbase pays a different pool than the feed's usual one, for hours
 * or days at a time. Stored data is never changed; at read time, per-feed figures leave out rows whose coinbase pays
 * an identified pool other than the feed's dated usual pool.
 *
 * Rules:
 *   usual pool     per difficulty epoch (EPOCH_BLOCKS = 2,016 heights), the pool the feed's counted non-empty
 *                  templates paid in the most transaction sets (ties: more templates, non-null before null, pool name).
 *                  A partial epoch with fewer than MIGRATION_MIN_HEIGHTS (144, ~1 Bitcoin day) counted heights for that
 *                  feed inherits the nearest established epoch's usual pool (or the window's overall usual pool when no
 *                  epoch has enough heights).
 *   migration      a feed's usual pool can change legitimately (for example, a proxy pool switching upstream). Inside a
 *                  span sharing one baseline usual pool, a clean prefix or suffix of at least MIGRATION_MIN_HEIGHTS
 *                  (144) counted heights paying another identified non-marketplace pool in >= 95% of identified sets
 *                  (and < 1% the old pool) sets that span's usual pool to the new pool from the switch height onward
 *                  (or up to it for a prefix).
 *   foreign        a row paying an identified pool other than the height's usual pool. Unidentified rows (pool === null)
 *                  and renter-chosen marketplaces (NiceHash) are never foreign, and a feed whose usual pool is
 *                  unidentified or NiceHash has no foreign rows.
 */
import { EPOCH_BLOCKS } from "./templateProviders";
import { addressFromScript } from "../utils/addressFromScript";
import { parseCoinbase } from "../utils/coinbaseParser";
import { poolForAddress, type PoolAddressMap } from "./poolAddresses";
import type { StratumV1Data } from "./types";

/** Minimum counted heights (~1 Bitcoin day) for an epoch to stand on its own or for a clean mid-epoch migration. */
export const MIGRATION_MIN_HEIGHTS = 144;
/** Share of identified non-marketplace sets required for a sustained pool migration. */
export const MIGRATION_MIN_SHARE = 0.95;
/** Maximum share of the previous usual pool allowed inside a sustained migration span. */
export const MIGRATION_MAX_OLD_SHARE = 0.01;
/** Pools where the hashrate buyer chooses the coinbase: never marked foreign, and never judged as a fixed family. */
export const NEVER_FOREIGN_POOLS: ReadonlySet<string> = new Set(["nicehash"]);

/** One epoch's summary context outside the main window (e.g. earlier heights of the first epoch in a trailing window). */
export interface EpochContextRow {
  epoch: number;
  feed: string;
  pool: string | null;
  /** Distinct counted heights this feed had in the context slice of `epoch` (outside the main window). */
  heights: number;
  sets: number;
  templates?: number;
}

export interface ForeignFilterOptions {
  /** Minimum counted heights for an epoch to fix its own usual pool (default MIGRATION_MIN_HEIGHTS). */
  minEpochHeights?: number;
  /** Minimum counted heights for a clean prefix/suffix migration inside a baseline span (default MIGRATION_MIN_HEIGHTS). */
  minMigrationHeights?: number;
  /** Pool names (lowercase) never treated as foreign (default NEVER_FOREIGN_POOLS). */
  neverForeign?: ReadonlySet<string>;
  /** Full-epoch context rows outside the main window so a partial boundary epoch knows its true established usual pool. */
  epochContext?: readonly EpochContextRow[];
}

/** One row of a feed's counted transaction sets per paid pool (either per height or already summed when height is null). */
export interface FeedCountRow {
  height?: number | null;
  feed: string;
  pool: string | null;
  sets: number;
  templates?: number;
}

/** One maximal run of counted heights on which a feed sent foreign rows paying a given pool. */
export interface ForeignEpisode {
  /** The other pool paid, or null when redacted (excluded pool). */
  pool: string | null;
  start_height: number;
  end_height: number;
  heights: number;
  sets: number;
  templates: number;
}

export interface FeedClassification {
  feed: string;
  /** The feed's usual pool in its latest dated period; null when unidentified. */
  currentUsual: string | null;
  /** Start height of the active period when a migration occurred within the window; null otherwise. */
  migratedAt: number | null;
  /** Non-foreign sets in the active period (all kept sets when no in-window migration). */
  keptSets: number;
  /** Sets paying `currentUsual` in the active period. */
  currentUsualSets: number;
  /** All identified non-foreign pools paid by this feed in the window (across all regimes). */
  paidPools: Set<string>;
  /** Total sets excluded as foreign across the window. */
  foreignSets: number;
  /** Total templates excluded as foreign across the window. */
  foreignTemplates: number;
  /** Maximal runs of foreign rows (present when per-height rows were supplied and any row was foreign). */
  episodes: ForeignEpisode[];
  /** Dated usual pool per counted height (empty for summary-only inputs without heights). */
  usualByHeight: ReadonlyMap<number, string | null>;
}

interface PoolTotals {
  sets: number;
  templates: number;
}

export function isNeverForeignPool(
  pool: string | null | undefined,
  neverForeign: ReadonlySet<string> = NEVER_FOREIGN_POOLS,
): boolean {
  return typeof pool === "string" && neverForeign.has(pool.toLowerCase());
}

/** True when `paidPool` is an identified non-marketplace pool that differs from an identified non-marketplace `usualPool`. */
export function isForeignPayer(
  paidPool: string | null | undefined,
  usualPool: string | null | undefined,
  neverForeign: ReadonlySet<string> = NEVER_FOREIGN_POOLS,
): boolean {
  if (!usualPool || isNeverForeignPool(usualPool, neverForeign)) return false;
  if (!paidPool || isNeverForeignPool(paidPool, neverForeign)) return false;
  return paidPool !== usualPool;
}

/**
 * Pick the usual pool from set/template totals: most sets wins, then most templates, then identified over
 * unidentified (null), then lexicographically smallest pool name for deterministic ties.
 */
export function pickUsualPool(totals: ReadonlyMap<string | null, PoolTotals>): string | null {
  let best: string | null = null;
  let bestSets = -1;
  let bestTemplates = -1;
  let hasBest = false;
  for (const [pool, { sets, templates }] of totals) {
    if (sets <= 0) continue;
    const better =
      !hasBest ||
      sets > bestSets ||
      (sets === bestSets && (
        templates > bestTemplates ||
        (templates === bestTemplates && (
          (pool !== null && best === null) ||
          (pool !== null && best !== null && pool < best)
        ))
      ));
    if (better) {
      best = pool;
      bestSets = sets;
      bestTemplates = templates;
      hasBest = true;
    }
  }
  return best;
}

function addTotal(m: Map<string | null, PoolTotals>, pool: string | null, sets: number, templates: number) {
  const cur = m.get(pool);
  if (cur) { cur.sets += sets; cur.templates += templates; }
  else m.set(pool, { sets, templates });
}

interface HeightEntry {
  height: number;
  rows: { pool: string | null; sets: number; templates: number }[];
  /** Top identified non-marketplace pool at this height, or null if none. */
  topIdentified: string | null;
}

/**
 * Inside a contiguous slice of `entries[lo..hi]` sharing baseline usual pool `baseline`, detect a clean migration
 * to another identified non-marketplace pool at either the suffix (late migration) or the prefix (early migration).
 * Mutates `usual[lo..hi]` in place when a clean migration is found.
 */
function detectSpanMigration(
  entries: readonly HeightEntry[],
  usual: (string | null)[],
  lo: number,
  hi: number,
  baseline: string,
  minHeights: number,
  neverForeign: ReadonlySet<string>,
) {
  const spanLen = hi - lo + 1;
  if (spanLen < minHeights) return;

  // Candidate for suffix migration: the top identified non-marketplace pool at the tail of the span.
  const tailCandidate = (() => {
    for (let i = hi; i >= lo; i--) {
      const p = entries[i].topIdentified;
      if (p !== null) return p;
    }
    return null;
  })();

  if (tailCandidate && tailCandidate !== baseline) {
    const totals = new Map<string | null, PoolTotals>();
    let idSets = 0;
    let candSets = 0;
    let oldSets = 0;
    let candHeights = 0;
    let bestStart = -1;
    for (let i = hi; i >= lo; i--) {
      const e = entries[i];
      let hasCand = false;
      for (const r of e.rows) {
        addTotal(totals, r.pool, r.sets, r.templates);
        if (r.pool !== null && !isNeverForeignPool(r.pool, neverForeign)) {
          idSets += r.sets;
          if (r.pool === tailCandidate) { candSets += r.sets; hasCand = true; }
          if (r.pool === baseline) oldSets += r.sets;
        }
      }
      if (hasCand) candHeights++;
      const count = hi - i + 1;
      if (
        count >= minHeights &&
        candHeights >= minHeights &&
        e.topIdentified === tailCandidate &&
        idSets > 0 &&
        candSets / idSets >= MIGRATION_MIN_SHARE &&
        oldSets / idSets < MIGRATION_MAX_OLD_SHARE &&
        pickUsualPool(totals) === tailCandidate
      ) {
        bestStart = i;
      }
    }
    if (bestStart >= 0) {
      for (let i = bestStart; i <= hi; i++) usual[i] = tailCandidate;
      return;
    }
  }

  // Candidate for prefix migration (feed switched early in the span, so `baseline` is already the new pool).
  const headCandidate = (() => {
    for (let i = lo; i <= hi; i++) {
      const p = entries[i].topIdentified;
      if (p !== null) return p;
    }
    return null;
  })();

  if (headCandidate && headCandidate !== baseline) {
    const totals = new Map<string | null, PoolTotals>();
    let idSets = 0;
    let candSets = 0;
    let oldSets = 0;
    let candHeights = 0;
    let bestEnd = -1;
    for (let i = lo; i <= hi; i++) {
      const e = entries[i];
      let hasCand = false;
      for (const r of e.rows) {
        addTotal(totals, r.pool, r.sets, r.templates);
        if (r.pool !== null && !isNeverForeignPool(r.pool, neverForeign)) {
          idSets += r.sets;
          if (r.pool === headCandidate) { candSets += r.sets; hasCand = true; }
          if (r.pool === baseline) oldSets += r.sets;
        }
      }
      if (hasCand) candHeights++;
      const count = i - lo + 1;
      if (
        count >= minHeights &&
        candHeights >= minHeights &&
        e.topIdentified === headCandidate &&
        idSets > 0 &&
        candSets / idSets >= MIGRATION_MIN_SHARE &&
        oldSets / idSets < MIGRATION_MAX_OLD_SHARE &&
        pickUsualPool(totals) === headCandidate
      ) {
        bestEnd = i;
      }
    }
    if (bestEnd >= 0) {
      for (let i = lo; i <= bestEnd; i++) usual[i] = headCandidate;
    }
  }
}

function classifySingleFeed(
  feed: string,
  rows: readonly FeedCountRow[],
  contextRows: readonly EpochContextRow[],
  minEpochHeights: number,
  minMigrationHeights: number,
  neverForeign: ReadonlySet<string>,
): FeedClassification {
  const hasHeights = rows.some(r => typeof r.height === "number");

  // Summary-only input (e.g., single-pool feeds aggregated in SQL, or callers without per-height rows).
  if (!hasHeights) {
    const totals = new Map<string | null, PoolTotals>();
    for (const r of rows) {
      if (r.sets <= 0) continue;
      addTotal(totals, r.pool, r.sets, r.templates ?? r.sets);
    }
    const usual = pickUsualPool(totals);
    const paidPools = new Set<string>();
    let keptSets = 0;
    let usualSets = 0;
    let foreignSets = 0;
    let foreignTemplates = 0;
    for (const [pool, { sets, templates }] of totals) {
      if (isForeignPayer(pool, usual, neverForeign)) {
        foreignSets += sets;
        foreignTemplates += templates;
        continue;
      }
      keptSets += sets;
      if (pool === usual) usualSets += sets;
      if (pool !== null) paidPools.add(pool);
    }
    return {
      feed,
      currentUsual: usual,
      migratedAt: null,
      keptSets,
      currentUsualSets: usualSets,
      paidPools,
      foreignSets,
      foreignTemplates,
      episodes: [],
      usualByHeight: new Map(),
    };
  }

  // Per-height rows: group by height (sorted ascending).
  const byHeight = new Map<number, Map<string | null, PoolTotals>>();
  const globalTotals = new Map<string | null, PoolTotals>();
  const distinctIdentified = new Set<string>();

  for (const r of rows) {
    if (r.sets <= 0 || typeof r.height !== "number") continue;
    const t = r.templates ?? r.sets;
    addTotal(globalTotals, r.pool, r.sets, t);
    if (r.pool !== null && !isNeverForeignPool(r.pool, neverForeign)) distinctIdentified.add(r.pool);
    let hm = byHeight.get(r.height);
    if (!hm) byHeight.set(r.height, (hm = new Map()));
    addTotal(hm, r.pool, r.sets, t);
  }

  const heights = [...byHeight.keys()].sort((a, b) => a - b);
  const entries: HeightEntry[] = heights.map(height => {
    const hm = byHeight.get(height)!;
    const idTotals = new Map<string | null, PoolTotals>();
    const list: { pool: string | null; sets: number; templates: number }[] = [];
    for (const [pool, tot] of hm) {
      list.push({ pool, sets: tot.sets, templates: tot.templates });
      if (pool !== null && !isNeverForeignPool(pool, neverForeign)) idTotals.set(pool, tot);
    }
    return { height, rows: list, topIdentified: idTotals.size ? pickUsualPool(idTotals) : null };
  });

  const globalUsual = pickUsualPool(globalTotals);
  const usual: (string | null)[] = new Array(entries.length).fill(globalUsual);
  let sparseUnjudged = false;

  // Only when a feed paid >= 2 distinct identified non-marketplace pools can foreign rows or migrations exist.
  if (distinctIdentified.size >= 2) {
    // 1. Epoch-local usual pool (dated reference per difficulty epoch), folded with any full-epoch boundary context.
    const epochTotals = new Map<number, { heights: number; totals: Map<string | null, PoolTotals> }>();
    for (const e of entries) {
      const ep = Math.floor(e.height / EPOCH_BLOCKS);
      let acc = epochTotals.get(ep);
      if (!acc) epochTotals.set(ep, (acc = { heights: 0, totals: new Map() }));
      acc.heights++;
      for (const r of e.rows) addTotal(acc.totals, r.pool, r.sets, r.templates);
    }
    const ctxHeightsByEpoch = new Map<number, number>();
    for (const ctx of contextRows) {
      if (ctx.sets <= 0 && ctx.heights <= 0) continue;
      let acc = epochTotals.get(ctx.epoch);
      if (!acc) epochTotals.set(ctx.epoch, (acc = { heights: 0, totals: new Map() }));
      addTotal(acc.totals, ctx.pool, ctx.sets, ctx.templates ?? ctx.sets);
      ctxHeightsByEpoch.set(ctx.epoch, Math.max(ctxHeightsByEpoch.get(ctx.epoch) ?? 0, ctx.heights));
    }
    for (const [ep, h] of ctxHeightsByEpoch) epochTotals.get(ep)!.heights += h;

    const established = new Map<number, string | null>();
    for (const [ep, acc] of epochTotals) {
      if (acc.heights >= minEpochHeights) established.set(ep, pickUsualPool(acc.totals));
    }
    const establishedEpochs = [...established.keys()].sort((a, b) => a - b);

    if (establishedEpochs.length === 0) {
      // Sparse feed: no epoch has enough counted heights to establish a usual pool. Stay conservative and drop nothing.
      sparseUnjudged = true;
      usual.fill(null);
    } else {
      const epochUsual = new Map<number, string | null>();
      for (const ep of epochTotals.keys()) {
        if (established.has(ep)) {
          epochUsual.set(ep, established.get(ep)!);
        } else {
          // Nearest established epoch (prefer the later one on a tie).
          let nearest = establishedEpochs[0];
          let bestDist = Math.abs(ep - nearest);
          for (const cand of establishedEpochs) {
            const d = Math.abs(ep - cand);
            if (d < bestDist || (d === bestDist && cand > nearest)) { nearest = cand; bestDist = d; }
          }
          epochUsual.set(ep, established.get(nearest)!);
        }
      }
      for (let i = 0; i < entries.length; i++) {
        usual[i] = epochUsual.get(Math.floor(entries[i].height / EPOCH_BLOCKS)) ?? null;
      }

      // 2. Mid-epoch / boundary clean migration detection inside each contiguous same-baseline span.
      let spanStart = 0;
      while (spanStart < entries.length) {
        const base = usual[spanStart];
        let spanEnd = spanStart;
        while (spanEnd + 1 < entries.length && usual[spanEnd + 1] === base) spanEnd++;
        if (base !== null && !isNeverForeignPool(base, neverForeign)) {
          detectSpanMigration(entries, usual, spanStart, spanEnd, base, minMigrationHeights, neverForeign);
        }
        spanStart = spanEnd + 1;
      }
    }
  }

  const usualByHeight = new Map<number, string | null>();
  for (let i = 0; i < entries.length; i++) usualByHeight.set(entries[i].height, usual[i]);

  // Identify the active regime (from the last usual-pool change to the end of the window).
  // For sparse unjudged feeds (no established epoch), keep `globalUsual` for display while dropping zero rows.
  const currentUsual = sparseUnjudged ? globalUsual : entries.length ? usual[entries.length - 1] : null;
  let activeStartIdx = 0;
  if (!sparseUnjudged) {
    for (let i = entries.length - 2; i >= 0; i--) {
      if (usual[i] !== currentUsual) { activeStartIdx = i + 1; break; }
    }
  }
  const migratedAt = !sparseUnjudged && activeStartIdx > 0 ? entries[activeStartIdx].height : null;

  // Classify every row, aggregate active-period totals, and collect maximal foreign episodes.
  const paidPools = new Set<string>();
  let keptSets = 0;
  let currentUsualSets = 0;
  let foreignSets = 0;
  let foreignTemplates = 0;
  const foreignByPool = new Map<string, Map<number, PoolTotals>>();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const u = usual[i];
    const inActive = i >= activeStartIdx;
    for (const r of e.rows) {
      if (isForeignPayer(r.pool, u, neverForeign)) {
        foreignSets += r.sets;
        foreignTemplates += r.templates;
        let byH = foreignByPool.get(r.pool!);
        if (!byH) foreignByPool.set(r.pool!, (byH = new Map()));
        const cur = byH.get(e.height);
        if (cur) { cur.sets += r.sets; cur.templates += r.templates; }
        else byH.set(e.height, { sets: r.sets, templates: r.templates });
        continue;
      }
      if (r.pool !== null) paidPools.add(r.pool);
      if (inActive) {
        keptSets += r.sets;
        if (r.pool === currentUsual) currentUsualSets += r.sets;
      }
    }
  }

  // Maximal runs over the feed's counted heights where each height has a foreign row paying `pool`.
  const episodes: ForeignEpisode[] = [];
  for (const [pool, byH] of [...foreignByPool].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    let cur: ForeignEpisode | null = null;
    for (const e of entries) {
      const hit = byH.get(e.height);
      if (!hit) {
        if (cur) { episodes.push(cur); cur = null; }
        continue;
      }
      if (!cur) {
        cur = { pool, start_height: e.height, end_height: e.height, heights: 0, sets: 0, templates: 0 };
      }
      cur.end_height = e.height;
      cur.heights++;
      cur.sets += hit.sets;
      cur.templates += hit.templates;
    }
    if (cur) episodes.push(cur);
  }
  episodes.sort((a, b) => a.start_height - b.start_height || (a.pool ?? "").localeCompare(b.pool ?? ""));

  return {
    feed,
    currentUsual,
    migratedAt,
    keptSets,
    currentUsualSets,
    paidPools,
    foreignSets,
    foreignTemplates,
    episodes,
    usualByHeight,
  };
}

/**
 * Classify each feed's rows into non-foreign vs foreign using the dated usual-pool rule.
 * Stored rows are never mutated; callers use the result to exclude foreign rows from per-feed figures.
 */
export function classifyFeedHistory(
  rows: readonly FeedCountRow[],
  opts: ForeignFilterOptions = {},
): Map<string, FeedClassification> {
  const minEpochHeights = opts.minEpochHeights ?? MIGRATION_MIN_HEIGHTS;
  const minMigrationHeights = opts.minMigrationHeights ?? MIGRATION_MIN_HEIGHTS;
  const neverForeign = opts.neverForeign ?? NEVER_FOREIGN_POOLS;

  const byFeed = new Map<string, FeedCountRow[]>();
  for (const r of rows) {
    if (r.sets <= 0) continue;
    let list = byFeed.get(r.feed);
    if (!list) byFeed.set(r.feed, (list = []));
    list.push(r);
  }

  const contextByFeed = new Map<string, EpochContextRow[]>();
  for (const ctx of opts.epochContext ?? []) {
    let list = contextByFeed.get(ctx.feed);
    if (!list) contextByFeed.set(ctx.feed, (list = []));
    list.push(ctx);
  }

  const out = new Map<string, FeedClassification>();
  for (const [feed, list] of byFeed) {
    out.set(
      feed,
      classifySingleFeed(feed, list, contextByFeed.get(feed) ?? [], minEpochHeights, minMigrationHeights, neverForeign),
    );
  }
  return out;
}

// --- Live template identification (browser-side, from /api/pool-addresses + coinbase outputs) -------------------------

/**
 * Identify which pool a template's decoded coinbase outputs pay, against `map` (/api/pool-addresses).
 * Returns `usualPool` if any output pays it, a never-foreign pool (NiceHash) if any output pays it, else the first
 * identified pool paid by any output, or `null` when no output address is known (unidentified).
 */
export function identifyTemplatePaidPool(
  outputs: readonly { address?: string }[] | null | undefined,
  map: PoolAddressMap | null,
  usualPool?: string | null,
  neverForeign: ReadonlySet<string> = NEVER_FOREIGN_POOLS,
): string | null {
  if (!outputs || outputs.length === 0 || !map) return null;
  let firstOther: string | null = null;
  let marketplace: string | null = null;
  for (const o of outputs) {
    if (!o.address) continue;
    const label = poolForAddress(o.address, map);
    if (!label) continue;
    if (usualPool && label.pool === usualPool) return usualPool;
    if (isNeverForeignPool(label.pool, neverForeign)) { marketplace = label.pool; continue; }
    if (firstOther === null) firstOther = label.pool;
  }
  return marketplace ?? firstOther;
}

/**
 * Check whether decoded coinbase outputs are foreign for a feed whose usual pool is `usualPool`.
 * Returns the foreign pool name if foreign, else `null` (matching, unknown, NiceHash, or no usual pool).
 */
export function foreignPoolFromOutputs(
  outputs: readonly { address?: string }[] | null | undefined,
  usualPool: string | null | undefined,
  map: PoolAddressMap | null,
  neverForeign: ReadonlySet<string> = NEVER_FOREIGN_POOLS,
): string | null {
  if (!usualPool || isNeverForeignPool(usualPool, neverForeign) || !map) return null;
  const paid = identifyTemplatePaidPool(outputs, map, usualPool, neverForeign);
  return isForeignPayer(paid, usualPool, neverForeign) ? paid : null;
}

// Cached payout-address extraction for raw Stratum templates (templates are immutable once buffered).
type RawCoinbase = Pick<StratumV1Data, "coinbase1" | "extranonce1" | "extranonce2_length" | "coinbase2">;
const rawAddressCache = new WeakMap<object, readonly string[]>();

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Extract payout addresses from a raw Stratum template's coinbase, cached by template object identity. */
export function rawTemplateAddresses(t: RawCoinbase): readonly string[] {
  const cached = rawAddressCache.get(t);
  if (cached !== undefined) return cached;
  const en1 = t.extranonce1 || "";
  const en2Len = Number(t.extranonce2_length);
  const parsed = parseCoinbase(t.coinbase1, en1, Number.isInteger(en2Len) && en2Len >= 0 ? en2Len : 0, t.coinbase2);
  if (!parsed.ok || parsed.outputs.length === 0) {
    rawAddressCache.set(t, []);
    return [];
  }
  const rawHex = t.coinbase1 + en1 + "00".repeat(Number.isInteger(en2Len) && en2Len >= 0 ? en2Len : 0) + t.coinbase2;
  const raw = hexToBytes(rawHex);
  const addresses: string[] = [];
  for (const o of parsed.outputs) {
    const addr = addressFromScript(raw.subarray(o.script.start, o.script.end));
    if (addr !== null) addresses.push(addr);
  }
  rawAddressCache.set(t, addresses);
  return addresses;
}

/**
 * Check whether a raw Stratum template is foreign for a feed whose usual pool is `usualPool`.
 * Returns the foreign pool name if foreign, else `null`.
 */
export function foreignPoolFromRawTemplate(
  t: RawCoinbase,
  usualPool: string | null | undefined,
  map: PoolAddressMap | null,
  neverForeign: ReadonlySet<string> = NEVER_FOREIGN_POOLS,
): string | null {
  if (!usualPool || isNeverForeignPool(usualPool, neverForeign) || !map) return null;
  const addrs = rawTemplateAddresses(t);
  if (addrs.length === 0) return null;
  const outputs = addrs.map(address => ({ address }));
  return foreignPoolFromOutputs(outputs, usualPool, map, neverForeign);
}
