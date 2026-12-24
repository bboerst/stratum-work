/**
 * The digest of one block height (/api/height-digest, and /llms/height/<h> as text): what our stored templates and
 * blocks say about it, in a few KB, with the same numbers over the heights before it so a reader can tell an ordinary
 * height from an unusual one. Made for AI agents, which can't read the per-height routes (megabytes) and otherwise
 * need dozens of requests to learn what is routine.
 *
 * Words as in docs/glossary.md: a FEED is the templates we collect from one pool endpoint, under our label; a POOL is
 * who a block pays or names. The digest never maps one to the other.
 *
 * What a number is:
 *   OBSERVED  counts and receive times of templates, a block's arrival at our node, its size and transaction count
 *   VERIFIED  a template carrying exactly a block's transaction set (its merkle path equals the block's)
 *   INFERRED  the pool that mined a block (its coinbase against the public pool list), a fork episode's kind
 *   MODELLED  `departures`: a value compared with the heights before it by the rules below. They are thresholds we
 *             chose, not facts; every one names the numbers it rests on.
 *
 * Templates at a height are those received inside its window (height_window(); docs/methodology.md, "Which templates
 * belong to a height"), on every connection of a feed. Exact copies on a feed's connections count once. A transaction
 * set is a template's merkle branches; empty templates have none and are counted apart.
 *
 * The baseline is the BASELINE_HEIGHTS heights before the one asked for, each counted the same way by the same
 * statement. A height's counts are kept in memory for good once its window has closed and its block's merkle path is
 * stored (they can't change any more), so after the first request only new heights are read.
 *
 * Pools excluded from the live site (POOL_BLACKLIST): at a height at or below our tip the digest includes their feeds,
 * like the other analysis routes; above the tip (or with no tip) their feeds are left out of everything, the baseline
 * included, so the comparison stays like for like. No output identifies our connections: no extranonce, job id or
 * raw coinbase bytes are returned, and COINBASE_REDACT is applied before checking mid-height coinbase tag changes.
 */
import { LRUCache } from 'lru-cache';
import { getHighestBlock } from './db/blocks';
import { getMatchBlocks } from './db/block-template-matches';
import {
  getDigestBlocks, getDigestMatchRows, getHeightWindows, getMidHeightRows, getStaleBlocksAt, getTemplateCounts,
  type DigestBlockSql, type TemplateCountSql,
} from './db/height-digest';
import { blockMatches, matchesByPool, type BlockMatches, type CoinbaseFit, type MatchState } from './blockTemplateMatches';
import { blockArrivalMs } from './blockArrival';
import { detectMidHeightChanges, type MidHeightChange, type MidHeightChangeWhat } from './midHeightChanges';
import { blacklistedPoolNames } from './poolBlacklist';
import { getSummary } from './forksSummary';
import { pagePath, rankAtHeight, type ShareKind } from './forksPath';

export type { MidHeightChange, MidHeightChangeWhat };

/** Heights before the one asked for that make the baseline. */
export const BASELINE_HEIGHTS = 20;
/** A height that can still change (its window is open) is read again after this long when it is the one asked for. */
export const UNFINISHED_TTL_MS = 15_000;
/** ... and after this long as a baseline height: a median over 20 heights barely moves with a late template. */
export const BASELINE_TTL_MS = 5 * 60_000;
/** A closed height's digest is kept this long: its block's merkle path, pool and fork episodes can be filled in later. */
export const FINAL_TTL_MS = 5 * 60_000;

// The departure rules (MODELLED). Nothing is compared against fewer than MIN_BASE heights.
export const MIN_BASE = 10;
/** A value departs when it is more than FACTOR times the highest (or under 1/FACTOR of the lowest) before it. */
export const FACTOR = 2;
/** Rates are only compared at a height that has its block and lasted this long, against heights that lasted BASE_RATE_MIN_MS. */
export const RATE_MIN_MS = 120_000;
export const BASE_RATE_MIN_MS = 60_000;
/** A late first template or a long empty start must also exceed the highest before it by this much. */
export const FLOOR_MS = 5_000;
/** "Usually there": a feed at this share of the baseline heights. */
export const USUAL_SHARE = 0.8;
/** "Usually sharing": a pair's identical sets at this share of the baseline heights where both sent sets. */
export const PAIR_GONE_USUAL_SHARE = 0.95;
/** A pair's identical sets are new only with at least this many, and this share of the smaller feed's sets. */
export const PAIR_MIN_SHARED = 3;
export const PAIR_MIN_SHARE = 0.25;
/** Pairs listed (the most identical sets first); `pairs_omitted` counts the rest. */
export const MAX_PAIRS = 60;

// ---------------------------------------------------------------------------------------------------------------------
// A height's counts, as read

interface FeedCount {
  feed: string; templates: number; sets: number; empty_templates: number; connections: number;
  // times over timeable connections only; null: only kind 'vpn' connections had its templates (lib/db/height-digest.ts)
  first_us: number | null; first_empty_us: number | null; first_set_us: number | null;
}
interface ParentCount { feed: string; parent: string | null; templates: number }
interface PairCount { a: string; b: string; shared: number }
interface MatchCount { feed: string; connections: number; templates: number; first_us: number | null }

/** One height's template counts (every feed; exclusion is applied when a digest is made). */
export interface HeightCounts {
  height: number;
  final: boolean;                // its receive window had closed when it was read: no template can still arrive
  /** The active chain's block's merkle path length when the templates were counted (null: no block, or no path yet). */
  branches: number | null;
  at: number;                    // when read (ms)
  feeds: FeedCount[];
  parents: ParentCount[];
  pairs: PairCount[];
  matches: MatchCount[];
}

const num = (v: string | number | null): number | null => (v === null || v === undefined ? null : Number(v));

/** The statement's rows as per-height counts, for every height in [from, to] (a height without templates is empty). */
export function countsByHeight(rows: readonly TemplateCountSql[], from: number, to: number,
  final: ReadonlyMap<number, boolean>, at: number): Map<number, HeightCounts> {
  const out = new Map<number, HeightCounts>();
  for (let h = from; h <= to; h++) out.set(h, { height: h, final: final.get(h) === true, branches: null, at, feeds: [], parents: [], pairs: [], matches: [] });
  for (const r of rows) {
    const c = out.get(Number(r.height));
    if (!c) continue;
    if (r.kind === 'feed') {
      c.feeds.push({ feed: r.feed, templates: r.templates ?? 0, sets: r.sets ?? 0, empty_templates: r.empty_templates ?? 0,
        connections: r.conns ?? 0, first_us: num(r.first_us), first_empty_us: num(r.first_empty_us), first_set_us: num(r.first_set_us) });
    } else if (r.kind === 'parent') {
      c.parents.push({ feed: r.feed, parent: r.parent, templates: r.templates ?? 0 });
    } else if (r.kind === 'pair' && r.other !== null) {
      // feeds of a pair in one order everywhere (the database's collation need not be JavaScript's)
      const [a, b] = r.feed < r.other ? [r.feed, r.other] : [r.other, r.feed];
      c.pairs.push({ a, b, shared: r.sets ?? 0 });
    } else if (r.kind === 'match') {
      c.matches.push({ feed: r.feed, connections: r.conns ?? 0, templates: r.templates ?? 0, first_us: num(r.first_us) });
    } else if (r.kind === 'block') {
      c.branches = r.sets;
    }
  }
  return out;
}

/** The counts without some feeds (an excluded pool's, above the tip). */
function withoutFeeds(c: HeightCounts, drop: ReadonlySet<string>): HeightCounts {
  if (drop.size === 0) return c;
  return { ...c, feeds: c.feeds.filter(f => !drop.has(f.feed)), parents: c.parents.filter(p => !drop.has(p.feed)),
    pairs: c.pairs.filter(p => !drop.has(p.a) && !drop.has(p.b)), matches: c.matches.filter(m => !drop.has(m.feed)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The digest

export interface Stat { median: number; min: number; max: number; n: number }

export interface DigestFinding {
  key: string;                                   // the check, e.g. invalid_coinbase_no_merkle
  pools?: { pool: string; templates: number }[]; // invalid coinbase: the feeds whose templates it lists
  parents?: number;                              // prev_hash_fork: parents the stored finding lists
}

export interface DigestMatchFeed {
  feed: string;
  connections: string[];         // a, b, …: every connection that received the set, the first to receive it first
  lead_ms: number | null;        // its first copy arrived this long before the block reached our node (null: no arrival time,
                                 // or only kind 'vpn' connections had it: their times are never compared)
  templates: number;
  coinbase: CoinbaseFit | null;  // the best fit over its connections (lib/blockTemplateMatches.ts)
}

export interface DigestBlock {
  hash: string;
  pool: string | null;           // INFERRED from its coinbase when it was stored; null: not identified
  identified_by: 'address' | 'tag' | null;
  template_creator: string | null;
  seen_ms: number | null;        // OBSERVED: when it reached our node; null: not seen live
  seen_via: 'zmq' | 'reconcile' | null;   // reconcile: found later, so seen_ms is not an arrival
  time_ms: number;               // its header time (the miner's clock)
  transactions: number | null;
  size: number | null;
  weight: number | null;
  findings: DigestFinding[];
  match: {
    state: MatchState;           // verified / empty_block / no_match / unknown (the block's merkle path isn't stored)
    feeds: DigestMatchFeed[];    // VERIFIED: feeds that received exactly the block's transaction set, earliest first
    closest: { depth: number; transactions: number; feeds: string[] } | null;   // no_match: the closest sets
  };
}

export interface DigestFeed {
  feed: string;
  connections: number;           // our connections to it that received a template at this height
  templates: number;             // exact copies across its connections once
  sets: number;                  // distinct non-empty transaction sets
  empty_templates: number;
  /** How long it sent only empty templates: from its first template, if empty, to its first non-empty one; 0 when
   * its first template had transactions; null when it sent no non-empty template at all. */
  empty_ms: number | null;
  /** Its first template after the earliest reliable feed's (ms; receive times, not adjusted for network delay); null
   * when only kind 'vpn' connections had its templates (their receive times include a tunnel: never compared). */
  first_ms: number | null;
  /** Whether we also have a template from it at the height before: only then is first_ms its first template. */
  reliable: boolean;
  parents: number;               // parents it built on
  templates_per_min: number | null;
  sets_per_min: number | null;
  /** The medians of the same numbers over the baseline heights it sent templates at (`heights` of them). */
  base: { heights: number; templates_per_min: number | null; sets_per_min: number | null; empty_ms: number | null; first_ms: number | null };
}

export interface DigestParent {
  hash: string | null;           // display order; null: a prev_hash that isn't 32 bytes
  kind: 'active' | 'stale' | 'unknown';   // the active chain's block at height - 1 / a recorded stale block / no block we know
  pool: string | null;           // a stale block's miner, when identified
  feeds: number;
  templates: number;
  names: string[];               // the feeds, unless it is the active chain's block (then: all the others)
}

export interface DigestPair {
  feeds: [string, string];
  shared: number;                // distinct non-empty transaction sets both received at this height
  of: number;                    // the fewer of the two feeds' distinct sets (shared / of = how much of it)
  prev: [number, number];        // baseline heights at which they shared a set, of those at which both sent sets
}

export interface DigestEpisode {
  parent: string;
  kind: ShareKind;               // 'stale' is recorded; the others are INFERRED (docs/methodology.md, "Forks")
  feeds: string[];
  templates: number;
  duration_ms: number | null;    // null: only VPN connections built on it (no time)
  link: string;                  // the site's page for it, a path
}

export type Departure =
  | { kind: 'finding'; key: string; prev: number }
  | { kind: 'empty_block'; prev: number }
  | { kind: 'block_size'; what: 'transactions' | 'size'; value: number; median: number; min: number; max: number }
  | { kind: 'fork'; parent: string | null; parent_kind: 'stale' | 'unknown'; feeds: number; templates: number; prev: number }
  | { kind: 'feed_absent'; feed: string; prev: number }
  | { kind: 'feed_new'; feed: string }
  | { kind: 'first_template_late'; feed: string; value_ms: number; median_ms: number; max_ms: number }
  | { kind: 'empty_long'; feed: string; value_ms: number; median_ms: number; max_ms: number }
  | { kind: 'only_empty'; feed: string; templates: number }
  | { kind: 'rate'; feed: string; what: 'templates' | 'sets'; value: number; median: number; min: number; max: number }
  | { kind: 'pair_new'; feeds: [string, string]; shared: number; of: number; both: number }
  | { kind: 'pair_gone'; feeds: [string, string]; prev: [number, number] }
  | { kind: 'mid_height_change'; feed: string; what: MidHeightChangeWhat; values: string[]; distinct: number; connections: number };

export interface DigestBaseline {
  from_height: number;
  to_height: number;
  heights: number;               // of them, heights with templates: what the feeds' numbers are compared with
  blocks: number;                // of them, heights with a stored block
  feeds: Stat | null;            // feeds with templates, per height
  empty_start_feeds: Stat | null;   // feeds whose first template was empty, per height
  interval_s: Stat | null;       // between consecutive blocks reaching our node
  transactions: Stat | null;
  size: Stat | null;
  findings: number;              // blocks with a stored finding
  match: Record<MatchState, number>;   // blocks by whether a stored template carried their transaction set
  match_lead_s: Stat | null;     // verified blocks: how long before the block the set first reached us
  forks: number;                 // heights with a feed on a parent other than the active chain's block
}

export interface HeightDigest {
  height: number;
  tip_height: number | null;     // the active chain's tip when this was computed
  generated_at: number;          // ms
  state: 'mined' | 'being_mined' | 'above_tip';
  final: boolean;                // the height's receive window has closed: its template counts can't change
  previous_block_seen_ms: number | null;
  /** When the zero of the feeds' first_ms was received (ms since the epoch; the earliest reliable feed's first
   *  template, a collector's clock); null: no template with a receive time. */
  first_template_ms: number | null;
  /** Between the blocks at height - 1 and height reaching our node; for a height without a block yet, so far. */
  duration_ms: number | null;
  block: DigestBlock | null;
  feeds: DigestFeed[];           // by first template
  absent_feeds: { feed: string; prev: number }[];   // no template here, but at `prev` of the baseline heights
  parents: DigestParent[];
  pairs: DigestPair[];
  pairs_omitted: number;
  /** Fork episodes at this height from the Forks summary, computed at its own tip_height; null: it couldn't be read. */
  forks: { tip_height: number | null; episodes: DigestEpisode[] } | null;
  baseline: DigestBaseline;
  departures: Departure[];
  links: { page: string; text: string; forks: string | null };
}

const round = (x: number, digits = 2) => { const f = 10 ** digits; return Math.round(x * f) / f; };

export function stat(values: readonly number[], digits = 2): Stat | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { median: round(median, digits), min: round(s[0], digits), max: round(s[s.length - 1], digits), n: s.length };
}

/** A block's arrival at our node, when it is one (lib/blockArrival.ts). */
const arrival = (b: DigestBlockSql | undefined): number | null => blockArrivalMs(b);

interface FeedNumbers {
  feed: string; connections: number; templates: number; sets: number; empty_templates: number;
  empty_ms: number | null; first_ms: number | null; reliable: boolean; parents: number;
  templates_per_min: number | null; sets_per_min: number | null;
}

/**
 * The zero of a height's first-template times (µs): the earliest reliable feed's first template (a feed we also hold a
 * template from at the height before); without one, the earliest observed. null: no timed template.
 */
function zeroUs(c: HeightCounts, prev: HeightCounts | undefined): number | null {
  const before = new Set((prev?.feeds ?? []).map(f => f.feed));
  // a feed without a time (only kind 'vpn' connections had its templates) is never first, nor reliable
  const timed = c.feeds.filter((f): f is FeedCount & { first_us: number } => f.first_us !== null);
  const reliable = timed.filter(f => before.has(f.feed));
  // only a reliable feed can be "first" (utils/poolTiming.ts computePoolTiming): without one, the earliest observed
  const from = reliable.length ? reliable : timed;
  return from.length ? Math.min(...from.map(f => f.first_us)) : null;
}

/** One height's numbers per feed: `prev` is the height before (for reliability), `durationMs` the height's length. */
export function feedNumbers(c: HeightCounts, prev: HeightCounts | undefined, durationMs: number | null): FeedNumbers[] {
  const before = new Set((prev?.feeds ?? []).map(f => f.feed));
  const zero = zeroUs(c, prev) ?? Infinity;
  const minutes = durationMs !== null && durationMs > 0 ? durationMs / 60_000 : null;
  return c.feeds.map(f => {
    const emptyFirst = f.first_empty_us !== null && (f.first_set_us === null || f.first_empty_us < f.first_set_us);
    return {
      feed: f.feed, connections: f.connections, templates: f.templates, sets: f.sets, empty_templates: f.empty_templates,
      empty_ms: f.first_set_us === null ? null : emptyFirst ? round((f.first_set_us - (f.first_empty_us as number)) / 1000, 0) : 0,
      first_ms: f.first_us === null ? null : round((f.first_us - zero) / 1000, 0),
      reliable: before.has(f.feed) && f.first_us !== null,
      parents: c.parents.filter(p => p.feed === f.feed).length,
      templates_per_min: minutes === null ? null : round(f.templates / minutes),
      sets_per_min: minutes === null ? null : round(f.sets / minutes),
    };
  }).sort((a, b) => (a.first_ms ?? Infinity) - (b.first_ms ?? Infinity) || (a.feed < b.feed ? -1 : 1));
}

/**
 * Whether a stored template carried a block's transaction set, from the counts alone (the baseline's blocks): the
 * block's merkle path as it was when the templates were counted, so the two are one snapshot.
 */
function matchState(c: HeightCounts): MatchState {
  if (c.branches === null) return 'unknown';
  if (c.branches === 0) return 'empty_block';
  return c.matches.length > 0 ? 'verified' : 'no_match';
}

/**
 * Whether a height's counts can be kept for good: its window has closed, and its block's merkle path was stored when
 * they were read (the backend fills an older block's path later, which changes which templates match it).
 */
const settled = (c: HeightCounts) => c.final && c.branches !== null;

function findingsOf(flags: unknown): DigestFinding[] {
  if (!Array.isArray(flags)) return [];
  return flags.filter((f): f is Record<string, unknown> => !!f && typeof f === 'object' && typeof (f as { key?: unknown }).key === 'string')
    .map(f => {
      const out: DigestFinding = { key: String(f.key) };
      const details = (f.details ?? {}) as { offenders?: unknown; groups?: unknown };
      if (Array.isArray(details.offenders)) {
        const by = new Map<string, number>();
        for (const o of details.offenders) {
          const name = o && typeof o === 'object' && typeof (o as { pool_name?: unknown }).pool_name === 'string' ? (o as { pool_name: string }).pool_name : null;
          if (name !== null) by.set(name, (by.get(name) ?? 0) + 1);
        }
        out.pools = [...by.entries()].map(([pool, templates]) => ({ pool, templates })).sort((a, b) => b.templates - a.templates || (a.pool < b.pool ? -1 : 1));
      }
      if (Array.isArray(details.groups)) out.parents = details.groups.length;
      return out;
    });
}

const above = (value: number, max: number, floor = 0) => value > max * FACTOR && value - max >= floor;
const below = (value: number, min: number) => value < min / FACTOR;

export interface DigestInputs {
  height: number;
  tip: number | null;
  now: number;
  /** Counts for heights height - BASELINE_HEIGHTS - 1 … height (missing heights are treated as empty). */
  counts: ReadonlyMap<number, HeightCounts>;
  /** The active chain's blocks over the same heights, lowest first (the first row of a height is its block). */
  blocks: readonly DigestBlockSql[];
  stale: readonly { height: number; hash: string; pool: string | null }[];
  /** The block's matches as /api/block-template-matches works them out; null above the tip. */
  match: BlockMatches | null;
  forks: HeightDigest['forks'];
  /** Rare mid-height template changes (tag, payout outputs, block version) detected at `height`. */
  midHeightChanges?: readonly MidHeightChange[];
  /** Feeds left out everywhere: an excluded pool's, when the height is above the tip. */
  drop: ReadonlySet<string>;
}

/** The digest from what was read. Pure: lib/__tests__/heightDigest.test.ts. */
export function buildDigest(i: DigestInputs): HeightDigest {
  const { height, tip, now } = i;
  const blockAt = new Map<number, DigestBlockSql>();
  for (const b of i.blocks) if (!blockAt.has(Number(b.height))) blockAt.set(Number(b.height), { ...b, height: Number(b.height) });
  const empty = (h: number): HeightCounts => ({ height: h, final: false, branches: null, at: now, feeds: [], parents: [], pairs: [], matches: [] });
  const raw = (h: number) => i.counts.get(h) ?? empty(h);
  const shown = (h: number) => withoutFeeds(raw(h), i.drop);
  const duration = (h: number): number | null => {
    const from = arrival(blockAt.get(h - 1)), to = arrival(blockAt.get(h));
    if (from === null) return null;
    if (to !== null) return to > from ? to - from : null;
    return !blockAt.has(h) && h === height && now > from ? now - from : null;
  };
  const stale = new Map(i.stale.map(s => [s.hash, s]));
  const parentKind = (h: number, hash: string | null): DigestParent['kind'] =>
    hash !== null && blockAt.get(h - 1)?.hash === hash ? 'active' : hash !== null && stale.has(hash) ? 'stale' : 'unknown';
  // without the block at h - 1 there is nothing to compare a parent with: no fork is claimed there
  const offActive = (h: number, c: HeightCounts) => (blockAt.has(h - 1) ? c.parents.filter(p => parentKind(h, p.parent) !== 'active') : []);

  // --- the baseline: the heights before, counted the same way ---------------------------------------------------------
  const base = { from: Math.max(1, height - BASELINE_HEIGHTS), to: height - 1 };
  const perFeed = new Map<string, { heights: number; tpm: number[]; spm: number[]; empty: number[]; first: number[] }>();
  const pairPrev = new Map<string, number>();
  const setHeights = new Map<string, Set<number>>();      // feed -> baseline heights at which it sent a non-empty set
  const b = { heights: 0, blocks: 0, feeds: [] as number[], emptyStart: [] as number[], interval: [] as number[], tx: [] as number[],
    size: [] as number[], findings: 0, match: { verified: 0, empty_block: 0, no_match: 0, unknown: 0 } as Record<MatchState, number>,
    lead: [] as number[], forks: 0 };
  for (let h = base.from; h <= base.to; h++) {
    const c = shown(h), d = duration(h), blk = blockAt.get(h);
    if (blk) {
      b.blocks++;
      if (d !== null) b.interval.push(d / 1000);
      if (blk.tx_count !== null) b.tx.push(blk.tx_count);
      if (blk.size !== null) b.size.push(blk.size);
      if (blk.has_findings) b.findings++;
      // a block's match is a fact about the block: counted over every feed, also in a digest that leaves some out
      const state = matchState(raw(h));
      b.match[state]++;
      const at = arrival(blk);
      const firsts = raw(h).matches.flatMap(m => (m.first_us === null ? [] : [m.first_us]));
      if (state === 'verified' && at !== null && firsts.length > 0) b.lead.push((at - Math.min(...firsts) / 1000) / 1000);
    }
    if (c.feeds.length === 0) continue;
    b.heights++;
    b.feeds.push(c.feeds.length);
    if (offActive(h, c).length > 0) b.forks++;
    const numbers = feedNumbers(c, shown(h - 1), d);
    b.emptyStart.push(numbers.filter(f => f.empty_ms === null || f.empty_ms > 0).length);
    for (const f of numbers) {
      let p = perFeed.get(f.feed);
      if (!p) perFeed.set(f.feed, (p = { heights: 0, tpm: [], spm: [], empty: [], first: [] }));
      p.heights++;
      if (d !== null && d >= BASE_RATE_MIN_MS) { p.tpm.push(f.templates_per_min as number); p.spm.push(f.sets_per_min as number); }
      if (f.empty_ms !== null) p.empty.push(f.empty_ms);
      if (f.reliable && f.first_ms !== null) p.first.push(f.first_ms);
      if (f.sets > 0) setHeights.set(f.feed, (setHeights.get(f.feed) ?? new Set()).add(h));
    }
    for (const p of c.pairs) pairPrev.set(`${p.a}\0${p.b}`, (pairPrev.get(`${p.a}\0${p.b}`) ?? 0) + 1);
  }
  const bothPrev = (x: string, y: string) => {
    const sx = setHeights.get(x), sy = setHeights.get(y);
    if (!sx || !sy) return 0;
    let n = 0;
    for (const h of sx) if (sy.has(h)) n++;
    return n;
  };
  const enough = b.heights >= MIN_BASE;

  // --- this height ----------------------------------------------------------------------------------------------------
  const c = shown(height), d = duration(height);
  const sql = blockAt.get(height) ?? null;
  const numbers = feedNumbers(c, shown(height - 1), d);
  const departures: Departure[] = [];

  let block: DigestBlock | null = null;
  if (sql) {
    const at = arrival(sql);
    const m = i.match;
    const byFeed = m ? matchesByPool(m.matches.filter(x => !i.drop.has(x.pool)), false) : [];
    block = {
      hash: sql.hash, pool: sql.pool && sql.pool !== 'Unknown' ? sql.pool : null,
      identified_by: sql.identified_by === 'address' || sql.identified_by === 'tag' ? sql.identified_by : null,
      template_creator: sql.template_creator,
      seen_ms: num(sql.seen_ms), seen_via: sql.seen_via === 'zmq' || sql.seen_via === 'reconcile' ? sql.seen_via : null,
      time_ms: Number(sql.time_ms), transactions: sql.tx_count, size: sql.size, weight: sql.weight,
      findings: findingsOf(sql.flags),
      match: {
        state: m ? (m.state === 'verified' && byFeed.length === 0 ? 'no_match' : m.state) : matchState(c),
        feeds: byFeed.map(p => ({ feed: p.pool, connections: p.connections.map(x => x.connection),
          lead_ms: at === null || p.t_ms === null ? null : round(at - p.t_ms, 0), templates: p.connections.reduce((n, x) => n + x.templates, 0), coinbase: p.coinbase })),
        closest: m?.closest ? { depth: m.closest.depth, transactions: m.closest.transactions, feeds: m.closest.pools.filter(p => !i.drop.has(p)) } : null,
      },
    };
    for (const f of block.findings) departures.push({ kind: 'finding', key: f.key, prev: b.findings });
    if (block.transactions === 1 || block.match.state === 'empty_block') departures.push({ kind: 'empty_block', prev: b.match.empty_block });
    if (b.blocks >= MIN_BASE) {
      for (const [what, value, s] of [['transactions', block.transactions, stat(b.tx, 0)], ['size', block.size, stat(b.size, 0)]] as const) {
        if (value === null || s === null || s.n < MIN_BASE || value <= 1) continue;
        if (above(value, s.max) || below(value, s.min)) departures.push({ kind: 'block_size', what, value, median: s.median, min: s.min, max: s.max });
      }
    }
  }

  // parents: every feed on the active chain's block is the routine state; anything else is a fork at this height
  const byParent = new Map<string, DigestParent>();
  for (const p of c.parents) {
    const kind = blockAt.has(height - 1) ? parentKind(height, p.parent) : (p.parent !== null && stale.has(p.parent) ? 'stale' : 'unknown');
    const key = p.parent ?? '';
    let e = byParent.get(key);
    if (!e) byParent.set(key, (e = { hash: p.parent, kind, pool: kind === 'stale' ? stale.get(p.parent as string)?.pool ?? null : null, feeds: 0, templates: 0, names: [] }));
    e.feeds++;
    e.templates += p.templates;
    e.names.push(p.feed);
  }
  const knownParent = blockAt.has(height - 1);
  const parents = [...byParent.values()].sort((x, y) => y.templates - x.templates || ((x.hash ?? '') < (y.hash ?? '') ? -1 : 1))
    .map(p => ({ ...p, names: p.kind === 'active' ? [] : p.names.sort() }));
  if (knownParent) {
    for (const p of parents) {
      if (p.kind !== 'active') departures.push({ kind: 'fork', parent: p.hash, parent_kind: p.kind, feeds: p.feeds, templates: p.templates, prev: b.forks });
    }
  }
  const scrubExcluded = (value: string): string => {
    if (i.drop.size === 0 || !value) return value;
    let out = value;
    const names = [...i.drop].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const name of names) {
      const rx = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      out = out.replace(rx, '*'.repeat(name.length));
    }
    return out;
  };
  for (const ch of i.midHeightChanges ?? []) {
    if (i.drop.has(ch.feed)) continue;
    const values = ch.what === 'tag' && i.drop.size > 0 ? ch.values.map(scrubExcluded) : ch.values;
    departures.push({ kind: 'mid_height_change', feed: ch.feed, what: ch.what, values, distinct: ch.distinct, connections: ch.connections });
  }

  const feeds: DigestFeed[] = numbers.map(f => {
    const p = perFeed.get(f.feed);
    const tpm = stat(p?.tpm ?? []), spm = stat(p?.spm ?? []), em = stat(p?.empty ?? [], 0), first = stat(p?.first ?? [], 0);
    if (enough && p === undefined) departures.push({ kind: 'feed_new', feed: f.feed });
    if (enough && f.reliable && f.first_ms !== null && first && first.n >= MIN_BASE && above(f.first_ms, Math.max(first.max, 0), FLOOR_MS)) {
      departures.push({ kind: 'first_template_late', feed: f.feed, value_ms: f.first_ms, median_ms: first.median, max_ms: first.max });
    }
    if (enough && em && em.n >= MIN_BASE) {
      if (f.empty_ms !== null && above(f.empty_ms, em.max, FLOOR_MS)) {
        departures.push({ kind: 'empty_long', feed: f.feed, value_ms: f.empty_ms, median_ms: em.median, max_ms: em.max });
      } else if (f.empty_ms === null && d !== null && d >= RATE_MIN_MS) {
        departures.push({ kind: 'only_empty', feed: f.feed, templates: f.templates });
      }
    }
    // rates only at a height that has its block: a height still being mined starts with a burst
    if (enough && sql !== null && d !== null && d >= RATE_MIN_MS) {
      for (const [what, value, s] of [['templates', f.templates_per_min, tpm], ['sets', f.sets_per_min, spm]] as const) {
        if (value === null || s === null || s.n < MIN_BASE) continue;
        if (what === 'sets' && f.sets === 0) continue;   // said by only_empty
        if (above(value, s.max) || below(value, s.min)) departures.push({ kind: 'rate', feed: f.feed, what, value, median: s.median, min: s.min, max: s.max });
      }
    }
    return { ...f, base: { heights: p?.heights ?? 0, templates_per_min: tpm?.median ?? null, sets_per_min: spm?.median ?? null,
      empty_ms: em?.median ?? null, first_ms: first?.median ?? null } };
  });

  // feeds usually there, with nothing here (a gap in our collection looks the same as a silent feed)
  const here = new Set(numbers.map(f => f.feed));
  const underway = sql !== null || (d !== null && d >= BASE_RATE_MIN_MS);
  const absent_feeds = [...perFeed.entries()].filter(([feed]) => !here.has(feed))
    .map(([feed, p]) => ({ feed, prev: p.heights })).sort((x, y) => y.prev - x.prev || (x.feed < y.feed ? -1 : 1));
  if (enough && underway) {
    for (const a of absent_feeds) if (a.prev >= USUAL_SHARE * b.heights) departures.push({ kind: 'feed_absent', feed: a.feed, prev: a.prev });
  }

  // pairs of feeds with identical transaction sets here, and whether they had them before
  const setsOf = new Map(numbers.map(f => [f.feed, f.sets]));
  const allPairs: DigestPair[] = c.pairs.map(p => ({
    feeds: [p.a, p.b] as [string, string], shared: p.shared, of: Math.min(setsOf.get(p.a) ?? 0, setsOf.get(p.b) ?? 0),
    prev: [pairPrev.get(`${p.a}\0${p.b}`) ?? 0, bothPrev(p.a, p.b)] as [number, number],
  })).sort((x, y) => y.shared - x.shared || (x.feeds.join('\0') < y.feeds.join('\0') ? -1 : 1));
  if (enough) {
    for (const p of allPairs) {
      if (p.prev[0] === 0 && p.prev[1] >= MIN_BASE && p.shared >= PAIR_MIN_SHARED && p.shared >= PAIR_MIN_SHARE * p.of) {
        departures.push({ kind: 'pair_new', feeds: p.feeds, shared: p.shared, of: p.of, both: p.prev[1] });
      }
    }
    if (d !== null && d >= RATE_MIN_MS) {
      const now_ = new Set(c.pairs.map(p => `${p.a}\0${p.b}`));
      for (const [key, shared] of pairPrev) {
        const [x, y] = key.split('\0');
        const both = bothPrev(x, y);
        if (now_.has(key) || both < MIN_BASE || shared < PAIR_GONE_USUAL_SHARE * both) continue;
        if ((setsOf.get(x) ?? 0) >= 5 && (setsOf.get(y) ?? 0) >= 5) departures.push({ kind: 'pair_gone', feeds: [x, y], prev: [shared, both] });
      }
    }
  }

  const final = raw(height).final;
  const forks = i.forks;
  return {
    height, tip_height: tip, generated_at: now,
    // a block that arrived between the tip being read and the blocks: mined (its excluded feeds stay out until the next read)
    state: sql !== null || (tip !== null && height <= tip) ? 'mined' : tip !== null && height === tip + 1 ? 'being_mined' : 'above_tip',
    final,
    previous_block_seen_ms: arrival(blockAt.get(height - 1)),
    first_template_ms: (() => { const z = zeroUs(c, shown(height - 1)); return z === null ? null : round(z / 1000, 3); })(),
    duration_ms: d,
    block, feeds, absent_feeds, parents,
    pairs: allPairs.slice(0, MAX_PAIRS), pairs_omitted: Math.max(0, allPairs.length - MAX_PAIRS),
    forks,
    baseline: {
      from_height: base.from, to_height: base.to, heights: b.heights, blocks: b.blocks,
      feeds: stat(b.feeds, 1), empty_start_feeds: stat(b.emptyStart, 1), interval_s: stat(b.interval, 0),
      transactions: stat(b.tx, 0), size: stat(b.size, 0), findings: b.findings, match: b.match, match_lead_s: stat(b.lead, 1), forks: b.forks,
    },
    departures,
    links: { page: `/height/${height}`, text: `/llms/height/${height}`, forks: (forks?.episodes.length ?? 0) > 0 ? `/forks/${height}` : null },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading and caching

// On globalThis: Next.js bundles /api/height-digest and /llms/height/<h> separately, each with its own copy of this
// module, and one cache per process is the point. Tests delete it to start cold.
interface Store {
  counts: LRUCache<number, HeightCounts>;
  matches: LRUCache<number, BlockMatches>;
  midHeight: LRUCache<number, { final: boolean; at: number; changes: MidHeightChange[] }>;
  digests: Map<number, { at: number; ttl: number; promise: Promise<HeightDigest> }>;
}
const COUNTS_ENTRIES = 600;       // a height's counts are some KB (its pairs most of it)
const DIGEST_ENTRIES = 300;
const holder = globalThis as { __heightDigest?: Store };
function store(): Store {
  return (holder.__heightDigest ??= {
    counts: new LRUCache<number, HeightCounts>({ max: COUNTS_ENTRIES }),
    matches: new LRUCache<number, BlockMatches>({ max: COUNTS_ENTRIES }),
    midHeight: new LRUCache<number, { final: boolean; at: number; changes: MidHeightChange[] }>({ max: COUNTS_ENTRIES }),
    digests: new Map(),
  });
}

/** Tests: forget every cached height. */
export function resetHeightDigestForTests(): void {
  delete holder.__heightDigest;
}

/**
 * The counts of heights [from, to]: from memory where they are still good (a settled height for good; any other for
 * UNFINISHED_TTL_MS when it is `target`, BASELINE_TTL_MS otherwise), the rest in one statement over the span that is
 * missing. Finality is read before the templates: a height that closes between the two reads is then only kept
 * briefly, never the other way round.
 */
async function readCounts(from: number, to: number, target: number, now: number): Promise<Map<number, HeightCounts>> {
  const { counts } = store();
  const good = (h: number) => {
    const c = counts.get(h);
    return c && (settled(c) || now - c.at <= (h === target ? UNFINISHED_TTL_MS : BASELINE_TTL_MS)) ? c : undefined;
  };
  const missing: number[] = [];
  for (let h = from; h <= to; h++) if (!good(h)) missing.push(h);
  if (missing.length > 0) {
    const lo = missing[0], hi = missing[missing.length - 1];
    const windows = await getHeightWindows(lo, hi);
    if (windows.length > 0) {
      const rows = await getTemplateCounts(lo, hi, windows[0].t_from, windows[0].t_to);
      const final = new Map(windows.map(w => [Number(w.height), w.final === true]));
      for (const [h, c] of countsByHeight(rows, lo, hi, final, now)) counts.set(h, c);
    }
  }
  const out = new Map<number, HeightCounts>();
  for (let h = from; h <= to; h++) { const c = counts.get(h); if (c) out.set(h, c); }
  return out;
}

/** The block's matches (lib/blockTemplateMatches.ts), kept for good once nothing about them can change. */
async function readMatch(height: number, hash: string, final: boolean): Promise<BlockMatches | null> {
  const { matches } = store();
  const kept = matches.get(height);
  if (kept && kept.hash === hash) return kept;
  const [blocks, rows] = await Promise.all([getMatchBlocks(height), getDigestMatchRows(height)]);
  const all = blockMatches(blocks, rows, []);
  const m = all.find(x => x.hash === hash) ?? null;
  // 'unknown' is the one state that still changes at a closed height: the backend fills a block's merkle path later
  if (m && final && m.state !== 'unknown') matches.set(height, m);
  return m;
}

/** Rare mid-height template changes at `height` (#460), kept for good once the height's receive window has closed. */
async function readMidHeightChanges(height: number, final: boolean, now: number): Promise<MidHeightChange[]> {
  const { midHeight } = store();
  const kept = midHeight.get(height);
  if (kept && (kept.final || now - kept.at <= UNFINISHED_TTL_MS)) return kept.changes;
  const rows = await getMidHeightRows(height);
  const changes = detectMidHeightChanges(rows);
  midHeight.set(height, { final, at: now, changes });
  return changes;
}

async function readForks(height: number, drop: ReadonlySet<string>): Promise<HeightDigest['forks']> {
  try {
    const s = await getSummary('all-lite');
    const all = s.episodes ?? [];
    // another chain's heights aren't Bitcoin's: an episode of that kind at this number is not at this height
    const here = rankAtHeight(all.filter(e => e.kind !== 'other_chain'), height);
    const episodes = here.map(e => ({
      parent: e.parent, kind: e.kind, feeds: e.pools.map(p => p.pool).filter(p => !drop.has(p)), templates: e.templates,
      duration_ms: e.duration_ms, link: pagePath(e, all, 'all'),
    }));
    // above the tip an excluded pool's feeds are left out, and with them an episode only they were in
    return { tip_height: s.tip_height ?? null, episodes: episodes.filter(e => drop.size === 0 || e.feeds.length > 0) };
  } catch (error) {
    console.error(`Height digest: reading the forks summary for ${height} failed:`, error);
    return null;
  }
}

async function compute(height: number, now: number): Promise<HeightDigest> {
  const tip = await getHighestBlock().then(b => (typeof b?.height === 'number' ? b.height : null));
  // POOL_BLACKLIST hides live work only: kept at a mined height (analysis), left out above the tip or without one
  const drop = new Set(tip !== null && height <= tip ? [] : blacklistedPoolNames());
  const from = Math.max(1, height - BASELINE_HEIGHTS - 1);
  const [counts, blocks, stale, forks] = await Promise.all([
    readCounts(from, height, height, now),
    getDigestBlocks(from, height, height),
    getStaleBlocksAt(from, height - 1),
    readForks(height, drop),
  ]);
  const block = blocks.find(b => Number(b.height) === height);
  const isFinal = counts.get(height)?.final === true;
  const [match, midHeightChanges] = await Promise.all([
    block ? readMatch(height, block.hash, isFinal) : Promise.resolve(null),
    readMidHeightChanges(height, isFinal, now),
  ]);
  return buildDigest({ height, tip, now, counts, blocks, stale, match, forks, midHeightChanges, drop });
}

/**
 * The digest of a height, computed at most once per FINAL_TTL_MS (a closed height) or UNFINISHED_TTL_MS (one that can
 * still change) per process; concurrent requests share one computation. `ttl_ms` is how long the result may be cached
 * by the caller's client.
 */
export async function getHeightDigest(height: number): Promise<{ digest: HeightDigest; ttl_ms: number }> {
  const { digests } = store();
  const now = Date.now();
  let entry = digests.get(height);
  if (!entry || now - entry.at > entry.ttl) {
    const promise = compute(height, now);
    const fresh = { at: now, ttl: UNFINISHED_TTL_MS, promise };
    entry = fresh;
    digests.delete(height);
    digests.set(height, fresh);
    while (digests.size > DIGEST_ENTRIES) digests.delete(digests.keys().next().value as number);
    promise.then(d => { if (d.final) fresh.ttl = FINAL_TTL_MS; },
      () => { if (digests.get(height) === fresh) digests.delete(height); });
  }
  const digest = await entry.promise;
  return { digest, ttl_ms: digest.final ? FINAL_TTL_MS : UNFINISHED_TTL_MS };
}

/**
 * The height a request names: a positive integer, or "last" for the active chain's tip. 'invalid' for anything else,
 * 'no-tip' when "last" was asked and no block is stored (or the tip couldn't be read: the caller's read throws).
 */
export async function requestedHeight(raw: string | null): Promise<number | 'invalid' | 'no-tip'> {
  if (raw === 'last') {
    const tip = (await getHighestBlock())?.height;
    return typeof tip === 'number' && tip > 0 ? tip : 'no-tip';
  }
  return raw !== null && /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : 'invalid';
}
