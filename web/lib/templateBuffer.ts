/**
 * Shared, bounded buffer of recent Stratum templates for the realtime visuals (#130).
 *
 * The buffer lives above the visuals (in DataStreamProvider), so switching between the table, timing chart and
 * Sankey keeps everything collected so far. It's seeded once from history (/api/realtime-prefill) and then fed by
 * /api/stream. The two overlap (sometimes across different collector connections, #397), so copies of the same
 * template content (`templateKey()`) are paired per occurrence rather than by receive time.
 *
 * Pure TypeScript, no React: unit-tested in lib/__tests__/templateBuffer.test.ts.
 */
import type { StratumV1Data } from './types';

export interface BufferedTemplate {
  key: string;
  /** Insertion order, strictly increasing. Incremental consumers process entries with seq > the last one they saw. */
  seq: number;
  /** Collector receive time, ms since the epoch (from the hex-nanosecond `timestamp`). */
  timeMs: number;
  /** This row's own receive time (`received_timestamp ?? timestamp`), ms: the order change detection compares in. */
  recvMs: number;
  data: StratumV1Data;
  /**
   * Nothing proves this template and the pool's one before it (in `recvMs` order) were consecutive: templates may have
   * been missed in between, so change detection doesn't compare them. Cleared when a later history read covers both.
   */
  gapBefore?: boolean;
  /** Came from the live stream (else from a history read). */
  live?: boolean;
  /**
   * The continuous observations that saw this template: a live run (`l<n>.<m>`: the stream between two gaps) or one
   * history response (`h<n>`). Two neighbours that share one are consecutive; see TemplateBuffer.
   */
  segs: string[];
  /**
   * A template of the pool between this one and the one before it is gone from the buffer (trimmed below the kept
   * heights) or was never added (below them): no observation can prove the two consecutive any more.
   */
  cut?: boolean;
}

export interface TemplateBufferLimits {
  /** Heights kept, ending at the current height (3 = the height being mined and the two before it). */
  heights: number;
  /** Hard cap on rows; the oldest (by receive time) go first. */
  maxRows: number;
}

export const DEFAULT_TEMPLATE_BUFFER_LIMITS: TemplateBufferLimits = { heights: 3, maxRows: 5000 };

/**
 * Templates more than this many heights above the Bitcoin tip can't be work on the next block, so they're dropped
 * (an unclassified other-chain template must not drag the window away from Bitcoin). Tip + 2 leaves room for a
 * block our backend hasn't seen yet.
 */
const MAX_HEIGHTS_ABOVE_TIP = 2;

const HEX_RE = /^(0[xX])?[0-9a-fA-F]+$/;
const U32_HEX_RE = /^(0[xX])?[0-9a-fA-F]{1,8}$/;
const BIG_1000 = BigInt(1000);

/**
 * The collector's hex-nanosecond `timestamp` → whole microseconds. Postgres stores µs, so the API returns the same
 * receive time with the last three nanosecond digits zeroed; comparing at µs makes both forms equal.
 */
export function timestampMicros(timestamp: string | undefined | null): bigint | null {
  if (!timestamp || !HEX_RE.test(timestamp)) return null;
  const hex = timestamp.startsWith('0x') || timestamp.startsWith('0X') ? timestamp.slice(2) : timestamp;
  try {
    return BigInt('0x' + hex) / BIG_1000;
  } catch {
    return null;
  }
}

/**
 * Max receive-time spread allowed when pairing cross-connection copies of the same template content
 * (matches `template_stream_lead()` / `STREAM_LEAD_MS` = 10 s). Two transmissions farther apart than this
 * are treated as distinct occurrences (e.g. a periodic re-send after a gap) rather than copies of one broadcast.
 */
const MAX_COPY_DELTA_MS = 10_000;

/**
 * A u32 hex field (version, nbits, ntime) normalised the way Postgres returns it: 8 lower-case hex digits without a
 * `0x` prefix. Non-u32 strings are lower-cased as given; missing values become `''`.
 */
function u32Hex(v: string | undefined | null): string {
  if (typeof v !== 'string') return '';
  if (U32_HEX_RE.test(v)) {
    const bare = v.length > 1 && v[0] === '0' && (v[1] === 'x' || v[1] === 'X') ? v.slice(2) : v;
    return bare.length === 8 ? bare.toLowerCase() : bare.toLowerCase().padStart(8, '0');
  }
  return v.toLowerCase();
}

function sameLower(a: unknown, b: unknown): boolean {
  const sa = typeof a === 'string' ? a : '';
  const sb = typeof b === 'string' ? b : '';
  return sa === sb || sa.toLowerCase() === sb.toLowerCase();
}

function sameU32(a: string | undefined | null, b: string | undefined | null): boolean {
  if (a === b) return true;
  return u32Hex(a) === u32Hex(b);
}

/**
 * Exact 7-field content equality matching `templateKey(a) === templateKey(b)`, comparing fields directly
 * with zero intermediate `merkle_branches.join()` string allocation.
 */
function sameContent(a: StratumV1Data, b: StratumV1Data): boolean {
  if (a.pool_name !== b.pool_name) return false;
  if (a.height !== b.height) return false;
  if (!sameU32(a.ntime, b.ntime)) return false;
  if (!sameU32(a.nbits, b.nbits)) return false;
  if (!sameU32(a.version, b.version)) return false;
  if (!sameLower(a.prev_hash, b.prev_hash)) return false;
  const ab = a.merkle_branches;
  const bb = b.merkle_branches;
  const al = Array.isArray(ab) ? ab.length : 0;
  const bl = Array.isArray(bb) ? bb.length : 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    if (!sameLower(ab[i], bb[i])) return false;
  }
  return true;
}

/**
 * Compact bucket fingerprint (~40 bytes) for `byContent`: avoids allocating and retaining ~900-byte joined
 * `merkle_branches` strings per buffered row. Guaranteed `sameContent(a, b) => contentBucketKey(a) === contentBucketKey(b)`;
 * collisions are separated by `sameContent()`.
 */
function contentBucketKey(d: StratumV1Data): string {
  const br = d.merkle_branches;
  const n = Array.isArray(br) ? br.length : 0;
  const b0 = n > 0 && typeof br[0] === 'string' ? br[0].slice(0, 8).toLowerCase() : '';
  const bl = n > 1 && typeof br[n - 1] === 'string' ? br[n - 1].slice(0, 8).toLowerCase() : '';
  return `${d.pool_name}|${d.height}|${u32Hex(d.ntime)}|${n}|${b0}|${bl}`;
}

/** Normalised `clean_jobs` flag (same truthiness as collector-go and templateDataProcessor.ts). */
function cleanJobsFlag(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return false;
}

/** Connection identity when present: `(site, replica)` preferred, else `source_id`. */
function sourceKey(data: Pick<StratumV1Data, 'site' | 'replica' | 'source_id'>): string | null {
  if (typeof data.site === 'string' && typeof data.replica === 'string') return `c:${data.site}\0${data.replica}`;
  if (typeof data.source_id === 'number') return `s:${data.source_id}`;
  return null;
}

interface CopyRecord {
  data: StratumV1Data;
  segs: string[];
  live: boolean;
  recvUs: bigint;
  recvMs: number;
  timeMs: number;
  source: string | null;
  vpn: boolean;
}

const BK = Symbol('bk');
const RECV_US = Symbol('recvUs');
const SRC = Symbol('src');
const CJ = Symbol('cj');
const COPIES = Symbol('copies');
const DEAD = Symbol('dead');
/** Gap after a server-throttled burst: change detection must not compare across it, but it must not trigger GapBackfill (#358). */
const NO_BACKFILL = Symbol('noBackfill');

/**
 * Internal entry stored in `TemplateBuffer`: Symbol-keyed metadata keeps single-copy entries compact (zero WeakMap,
 * zero EntryMeta, zero CopyRecord/Map allocations until a 2nd distinct copy merges) and invisible to `JSON.stringify`
 * and `Object.keys`.
 */
interface InternalEntry extends BufferedTemplate {
  [BK]: string;
  [RECV_US]: bigint;
  [SRC]: string | null;
  [CJ]: boolean;
  /** Lazily allocated only when a 2nd distinct copy (other connection or recvUs) merges onto this entry. */
  [COPIES]?: CopyRecord[];
  /** Marked during trim/setTip before `dropRemovedFromPools()` compacts `byPool`. */
  [DEAD]?: true;
  /** Throttled-burst gap excluded from GapBackfill (`pendingGaps` / `gapVersion`), cleared if a later read covers both sides. */
  [NO_BACKFILL]?: true;
}

interface PendingItem {
  data: StratumV1Data;
  pool: string;
  bk: string;
  seg: string;
  recvUs: bigint;
  recvMs: number;
  timeMs: number;
  cleanJobs: boolean;
  source: string | null;
  vpn: boolean;
}

interface MatchScore {
  exact: number;
  count: number;
  delta: number;
}

function isBetterScore(a: MatchScore, b: MatchScore): boolean {
  if (a.exact !== b.exact) return a.exact > b.exact;
  if (a.count !== b.count) return a.count > b.count;
  return a.delta < b.delta;
}

/** Whether `incoming` has a better timing copy than `current` (non-VPN always beats VPN; otherwise earliest `timeMs`). */
function preferCopyTiming(current: { timeMs: number; vpn: boolean }, incoming: { timeMs: number; vpn: boolean }): boolean {
  if (incoming.vpn && !current.vpn) return false;
  if (!incoming.vpn && current.vpn) return true;
  return incoming.timeMs < current.timeMs;
}

/** Materialises `entry[COPIES]` lazily when a 2nd distinct copy merges or participates in re-pairing. */
function ensureCopies(entry: InternalEntry): CopyRecord[] {
  if (!entry[COPIES]) {
    entry[COPIES] = [{
      data: entry.data,
      segs: entry.segs.slice(),
      live: entry.live === true,
      recvUs: entry[RECV_US],
      recvMs: entry.recvMs,
      timeMs: entry.timeMs,
      source: entry[SRC],
      vpn: entry.data.vpn === true,
    }];
  }
  return entry[COPIES];
}

/** Lookup the recorded `recvUs` for `source` on `entry` without allocating `[COPIES]` on 1-copy entries. */
function entrySourceRecvUs(entry: InternalEntry, source: string): bigint | undefined {
  const copies = entry[COPIES];
  if (!copies) return entry[SRC] === source ? entry[RECV_US] : undefined;
  for (let i = 0; i < copies.length; i++) {
    if (copies[i].source === source) return copies[i].recvUs;
  }
  return undefined;
}

/** Lookup the recorded `recvUs` for observation `seg` on `entry` without allocating `[COPIES]` on 1-copy entries. */
function entrySegRecvUs(entry: InternalEntry, seg: string): bigint | undefined {
  const copies = entry[COPIES];
  if (!copies) return entry.segs.includes(seg) ? entry[RECV_US] : undefined;
  for (let i = 0; i < copies.length; i++) {
    if (copies[i].segs.includes(seg)) return copies[i].recvUs;
  }
  return undefined;
}

/** Whether `entry` has any recorded copy with own receive time `recvUs`. */
function entryHasRecvUs(entry: InternalEntry, recvUs: bigint): boolean {
  const copies = entry[COPIES];
  if (!copies) return entry[RECV_US] === recvUs;
  for (let i = 0; i < copies.length; i++) {
    if (copies[i].recvUs === recvUs) return true;
  }
  return false;
}

/**
 * Exact-copy content key: pool + content (`height`, `prev_hash`, `merkle_branches`, `version`, `nbits`,
 * `ntime`), matching `templates_dedup` and `lib/streamDedup.ts` (#397).
 *
 * Keying on content (with per-occurrence pairing inside TemplateBuffer) merges copies of the same template seen on
 * different connections (e.g. the live stream on connection A and prefill/backfill history on connection B), keeping
 * the earliest non-VPN receive time and the union of observation segments while still keeping a connection's own
 * exact re-sends (`copy_no` 1, 2, …) as separate entries. Per-connection fields (`job_id`, `extranonce1`,
 * `coinbase1`, `coinbase2`, receive time) are omitted because pools may vary them across connections. Hex is
 * lower-cased (and u32 fields padded to 8 digits) because Postgres returns lower-case padded hex while the live
 * stream keeps the pool's formatting.
 */
export function templateKey(
  t: Pick<StratumV1Data, 'pool_name' | 'timestamp'>
    & Partial<Pick<StratumV1Data, 'received_timestamp' | 'height' | 'prev_hash' | 'merkle_branches' | 'version' | 'nbits' | 'ntime'>>,
): string | null {
  if (!t.pool_name || timestampMicros(t.timestamp) === null) return null;
  const height = Number.isInteger(t.height) ? String(t.height) : '';
  const prevHash = (t.prev_hash ?? '').toLowerCase();
  const branches = Array.isArray(t.merkle_branches)
    ? t.merkle_branches.map(b => (typeof b === 'string' ? b.toLowerCase() : '')).join(',')
    : '';
  return [
    t.pool_name,
    height,
    prevHash,
    branches,
    u32Hex(t.version),
    u32Hex(t.nbits),
    u32Hex(t.ntime),
  ].join('\0');
}

/**
 * Whether an incoming duplicate copy should replace `existing`'s timing and data: a VPN-only copy (`vpn: true`)
 * never overwrites a non-VPN receive time (`timing_source` rule), a non-VPN copy always replaces a VPN-only copy,
 * and otherwise the earliest `timeMs` wins.
 */
function preferTiming(existing: BufferedTemplate, incomingTimeMs: number, incomingVpn: boolean): boolean {
  const existingVpn = existing.data.vpn === true;
  if (incomingVpn && !existingVpn) return false;
  if (!incomingVpn && existingVpn) return true;
  return incomingTimeMs < existing.timeMs;
}

function compareEntries(a: BufferedTemplate, b: BufferedTemplate): number {
  return a.timeMs - b.timeMs || a.seq - b.seq;
}

/** Receive order (the order change detection compares in): own receive time, then insertion order. */
function compareReceived(a: BufferedTemplate, b: BufferedTemplate): number {
  return a.recvMs - b.recvMs || a.seq - b.seq;
}

const shareSeg = (a: BufferedTemplate, b: BufferedTemplate) => a.segs.some(s => b.segs.includes(s));
/** Whether `b` follows `a` (the pool's one before it) in one observation, with nothing of the pool left out between. */
const linked = (a: BufferedTemplate, b: BufferedTemplate) => !b.cut && shareSeg(a, b);

/** Index of a split history response segment (`h<n>.<k>`), or -1 if `segs` has none with `prefix`. */
function splitIndex(segs: string[], prefix: string): number {
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].startsWith(prefix)) return Number(segs[i].slice(prefix.length));
  }
  return -1;
}

export class TemplateBuffer {
  private readonly limits: TemplateBufferLimits;
  private count = 0;
  /** Compact-fingerprint index: stores the single entry directly in the 99% common case, promoting to an array only on repeats. */
  private readonly byContent = new Map<string, InternalEntry | InternalEntry[]>();
  private nextSeq = 1;
  private tip: number | null = null;
  private maxTemplateHeight: number | null = null;
  private snapshot: BufferedTemplate[] | null = null;
  /**
   * Which neighbours change detection may compare. Two templates of a pool that are neighbours in receive order are
   * consecutive only when one continuous observation saw both: one run of the live stream (a pool's stream between
   * two gaps, markGap), or one history response (a fresh read of the pool's recent templates; the collector writes
   * each connection's templates in receive order, so a read that has a template has every one before it). Anything
   * else (the pre-fill/stream seam, a pause, a reconnect, a throttled burst) leaves `gapBefore` set until a later
   * history read covers both sides.
   */
  private liveRunAll = 0;
  private readonly liveRunByPool = new Map<string, number>();
  /** Pools whose next live entry follows a live below-floor template (permanently unfillable cut). */
  private readonly pendingCutByPool = new Set<string>();
  /** Pools whose next live entry follows a server-throttled burst (gapBefore without GapBackfill). */
  private readonly noBackfillByPool = new Set<string>();
  private responses = 0;
  /** Each pool's entries in receive order. */
  private readonly byPool = new Map<string, InternalEntry[]>();
  /** Bumped whenever an entry gets a fillable `gapBefore`: a history read may now fill it in. */
  gapVersion = 0;

  /** Bumped on every change. */
  version = 0;
  /**
   * Bumped when an entry arrives out of order (older than something already buffered for that pool), e.g. the
   * pre-fill landing after the first live messages. Incremental consumers rebuild from entries() when it changes.
   */
  epoch = 0;

  constructor(limits: Partial<TemplateBufferLimits> = {}) {
    this.limits = { ...DEFAULT_TEMPLATE_BUFFER_LIMITS, ...limits };
  }

  get size(): number {
    return this.count;
  }

  get tipHeight(): number | null {
    return this.tip;
  }

  /** The height being mined: tip + 1, or the highest buffered template height if that's higher (or there's no tip). */
  get currentHeight(): number | null {
    const fromTip = this.tip === null ? null : this.tip + 1;
    if (fromTip === null) return this.maxTemplateHeight;
    if (this.maxTemplateHeight === null) return fromTip;
    return Math.max(fromTip, this.maxTemplateHeight);
  }

  /** Record the Bitcoin tip (highest block). Only moves forward: a re-indexed old block doesn't move it back. */
  setTip(height: number | null | undefined): boolean {
    if (height === null || height === undefined || !Number.isInteger(height) || height < 0) return false;
    if (this.tip !== null && height <= this.tip) return false;
    this.tip = height;
    if (this.maxTemplateHeight !== null && this.maxTemplateHeight > height + MAX_HEIGHTS_ABOVE_TIP) {
      // Drop anything the new tip shows can't be Bitcoin work.
      for (const list of this.byPool.values()) {
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          if (entry.data.height > height + MAX_HEIGHTS_ABOVE_TIP) this.removeEntry(entry);
        }
      }
      this.dropRemovedFromPools();
      this.recomputeMaxHeight();
    }
    this.trim();
    this.changed();
    return true;
  }

  /**
   * Merge templates (the history pre-fill, or the live stream with `live`). Returns how many new entries were added. A template
   * already buffered is not added again. Non-Bitcoin templates and pools rejected by `isAllowed` are skipped.
   */
  add(
    templates: StratumV1Data[],
    isAllowed: (poolName: string) => boolean = () => true,
    { live = false }: { live?: boolean } = {},
  ): number {
    let added = 0;
    let merged = false;
    let outOfOrder = false;
    const firstSeq = this.nextSeq;
    const newestByPool = new Map<string, number>();
    // One history response is one observation; each live template belongs to its pool's current run.
    const responseSeg = live ? null : `h${++this.responses}`;
    const recompute = new Set<string>();
    // Rows of this response below the kept heights are left out, so the response's other rows of that pool aren't one
    // contiguous stretch across them: each such row splits the pool's rows into separate observations.
    const skippedByPool = responseSeg === null ? null : this.belowFloorByPool(templates, isAllowed);

    // Deferred items that hit a multi-entry bucket or a non-exact cross-connection candidate; empty on the
    // 99% common path (fresh prefill rows, new live rows, and same-connection exact-recvUs backfill rows).
    let deferred: PendingItem[] | null = null;
    let seenDeferred: Set<string> | null = null;
    let seenMaxHeight = this.maxTemplateHeight;

    const newestForPool = (pool: string): number | undefined => {
      let newest = newestByPool.get(pool);
      if (newest !== undefined) return newest;
      const list = this.byPool.get(pool);
      if (!list || list.length === 0) return undefined;
      newest = -Infinity;
      for (let i = 0; i < list.length; i++) {
        if (list[i].timeMs > newest) newest = list[i].timeMs;
      }
      newestByPool.set(pool, newest);
      return newest;
    };

    const insertNew = (
      data: StratumV1Data,
      pool: string,
      bk: string,
      seg: string,
      recvUs: bigint,
      recvMs: number,
      timeMs: number,
      cleanJobs: boolean,
      source: string | null,
    ) => {
      const newest = newestForPool(pool);
      if (newest !== undefined && timeMs < newest) outOfOrder = true;
      if (newest === undefined || timeMs > newest) newestByPool.set(pool, timeMs);

      const seq = this.nextSeq++;
      const entry: InternalEntry = {
        key: `t${seq}`,
        seq,
        timeMs,
        recvMs,
        data,
        segs: [seg],
        [BK]: bk,
        [RECV_US]: recvUs,
        [SRC]: source,
        [CJ]: cleanJobs,
      };
      if (live) entry.live = true;
      this.count++;
      const cur = this.byContent.get(bk);
      if (cur === undefined) this.byContent.set(bk, entry);
      else if (Array.isArray(cur)) cur.push(entry);
      else this.byContent.set(bk, [cur, entry]);

      let list = this.byPool.get(pool);
      if (!list) this.byPool.set(pool, (list = []));
      if (live) {
        if (this.pendingCutByPool.delete(pool)) entry.cut = true;
        if (this.noBackfillByPool.delete(pool) && list.length > 0) entry[NO_BACKFILL] = true;
      }
      if (list.length === 0 || compareReceived(list[list.length - 1], entry) < 0) {
        // The usual case: the pool's newest. Only its own link to the one before it is new.
        const prev = list[list.length - 1];
        if (prev && responseSeg !== null && skippedByPool!.has(pool)) {
          const prefix = `${responseSeg}.`;
          const prevSplit = splitIndex(prev.segs, prefix);
          const curSplit = splitIndex(entry.segs, prefix);
          if (prevSplit >= 0 && curSplit > prevSplit) entry.cut = true;
        }
        list.push(entry);
        if (prev && !linked(prev, entry)) {
          entry.gapBefore = true;
          if (!entry.cut && !entry[NO_BACKFILL]) this.gapVersion++;
        }
      } else {
        let i = list.length;
        while (i > 0 && compareReceived(list[i - 1], entry) > 0) i--;
        list.splice(i, 0, entry);
        recompute.add(pool);
      }

      if (this.maxTemplateHeight === null || data.height > this.maxTemplateHeight) {
        this.maxTemplateHeight = data.height;
      }
      added++;
    };

    for (let tIdx = 0; tIdx < templates.length; tIdx++) {
      const data = templates[tIdx];
      // Other chains' templates arrive untagged (collectors don't classify, docs/design/one-templates-table.md): the
      // height bounds keep them out: at most MAX_HEIGHTS_ABOVE_TIP above the Bitcoin tip, and not below the kept
      // height range. One with a far height that arrives before the first tip is pruned when the tip arrives (setTip).
      if (!data || !isAllowed(data.pool_name)) continue;
      if (!Number.isInteger(data.height) || data.height <= 0) continue;
      if (this.tip !== null && data.height > this.tip + MAX_HEIGHTS_ABOVE_TIP) continue;
      const current = this.tip === null ? seenMaxHeight : seenMaxHeight === null ? this.tip + 1 : Math.max(this.tip + 1, seenMaxHeight);
      const floor = current === null ? null : current - this.limits.heights + 1;
      if (floor !== null && data.height < floor) {
        // A live template of an old height: the pool's next one must not be compared across it.
        // Marked as a permanent cut rather than a fillable gap: /api/realtime-prefill only reads
        // kept heights ([tip-1..tip+1]), so re-reading history cannot restore the dropped template.
        if (live && typeof data.pool_name === 'string') {
          this.markGap(data.pool_name);
          this.pendingCutByPool.add(data.pool_name);
        }
        continue;
      }

      const pool = data.pool_name;
      if (!pool) continue;
      const timeUs = timestampMicros(data.timestamp);
      if (timeUs === null) continue;
      const recvUs =
        data.received_timestamp && data.received_timestamp !== data.timestamp
          ? (timestampMicros(data.received_timestamp) ?? timeUs)
          : timeUs;
      const recvMs = Number(recvUs) / 1000;
      const timeMs = Number(timeUs) / 1000;

      let seg: string;
      if (responseSeg !== null) {
        const skipped = skippedByPool!.get(pool);
        if (skipped) {
          let before = 0;
          for (let i = 0; i < skipped.length; i++) if (skipped[i] < recvMs) before++;
          seg = `${responseSeg}.${before}`;
        } else {
          seg = responseSeg;
        }
      } else {
        seg = `l${this.liveRunAll}.${this.liveRunByPool.get(pool) ?? 0}`;
      }

      if (seenMaxHeight === null || data.height > seenMaxHeight) seenMaxHeight = data.height;
      const bk = contentBucketKey(data);
      const cleanJobs = cleanJobsFlag(data.clean_jobs);
      const source = sourceKey(data);
      const bucket = this.byContent.get(bk);

      // Fast path 1: unseen content bucket — insert directly in O(1), zero auxiliary allocations.
      if (bucket === undefined) {
        insertNew(data, pool, bk, seg, recvUs, recvMs, timeMs, cleanJobs, source);
        continue;
      }

      // Fast path 2: single-entry, single-copy bucket with an exact `recvUs` + same-connection match (covers 99%+ of
      // prefill/backfill overlaps and idempotent intra-batch re-deliveries with zero allocations).
      // Entries inserted earlier in THIS same `add()` call (`bucket.seq >= firstSeq`) only collapse exact same-seg
      // idempotent duplicates — never cross-seg merges when a below-floor row splits a batch into `hN.0` / `hN.1`.
      if (
        !Array.isArray(bucket) &&
        bucket[COPIES] === undefined &&
        bucket[CJ] === cleanJobs &&
        recvUs === bucket[RECV_US] &&
        source === bucket[SRC] &&
        sameContent(bucket.data, data)
      ) {
        if (bucket.segs.includes(seg)) {
          // Same observation segment: only an exact idempotent re-delivery (same coinbase) merges; otherwise defer
          // so two distinct notifications in the same µs stay separate.
          if (sameLower(data.coinbase1, bucket.data.coinbase1) && sameLower(data.coinbase2, bucket.data.coinbase2)) {
            continue;
          }
        } else if (bucket.seq < firstSeq) {
          bucket.segs.push(seg);
          recompute.add(pool);
          if (live) {
            if (!bucket.live) bucket.live = true;
            if (this.pendingCutByPool.delete(pool)) bucket.cut = true;
            this.noBackfillByPool.delete(pool);
          }
          if (preferTiming(bucket, timeMs, data.vpn === true)) {
            bucket.timeMs = timeMs;
            bucket.recvMs = recvMs;
            bucket.data = data;
            recompute.add(pool);
            merged = true;
            outOfOrder = true;
          }
          continue;
        }
      }

      // Slow path (cross-connection overlap, multi-occurrence repeats, bucket collisions): collect for monotonic DP.
      const ck = templateKey(data);
      if (ck === null) continue;
      const deliveryKey = `${ck}\0${seg}\0${source ?? ''}\0${recvUs.toString()}\0${cleanJobs ? 1 : 0}\0${(data.coinbase1 ?? '').toLowerCase()}\0${(data.coinbase2 ?? '').toLowerCase()}`;
      if (!seenDeferred) seenDeferred = new Set();
      if (seenDeferred.has(deliveryKey)) continue;
      seenDeferred.add(deliveryKey);
      if (!deferred) deferred = [];
      deferred.push({
        data,
        pool,
        bk,
        seg,
        recvUs,
        recvMs,
        timeMs,
        cleanJobs,
        source,
        vpn: data.vpn === true,
      });
    }

    if (deferred !== null && deferred.length > 0) {
      const { matched, rePairedPools } = this.pairOccurrences(deferred, live, firstSeq);
      for (const pool of rePairedPools) {
        const list = this.byPool.get(pool);
        if (list) list.sort(compareReceived);
        recompute.add(pool);
        merged = true;
        outOfOrder = true;
      }

      for (let idx = 0; idx < deferred.length; idx++) {
        const item = deferred[idx];
        const { data, pool, bk, seg, recvUs, recvMs, timeMs, cleanJobs, source, vpn } = item;
        const existing = matched.get(idx);
        if (existing) {
          this.recordCopy(existing, item, live);
          if (!existing.segs.includes(seg)) {
            existing.segs.push(seg);
            recompute.add(pool);
          }
          if (live) {
            if (!existing.live) existing.live = true;
            if (this.pendingCutByPool.delete(pool)) {
              existing.cut = true;
              recompute.add(pool);
            }
            this.noBackfillByPool.delete(pool);
          }
          if (preferTiming(existing, timeMs, vpn)) {
            const prevRecvMs = existing.recvMs;
            existing.timeMs = timeMs;
            existing.recvMs = recvMs;
            existing.data = data;
            existing[RECV_US] = recvUs;
            existing[SRC] = source;
            if (recvMs !== prevRecvMs) {
              const list = this.byPool.get(pool);
              if (list) list.sort(compareReceived);
            }
            recompute.add(pool);
            merged = true;
            if (existing.seq < firstSeq) outOfOrder = true;
          }
          continue;
        }
        insertNew(data, pool, bk, seg, recvUs, recvMs, timeMs, cleanJobs, source);
      }
    }

    // A flag that changes on an entry already handed out needs consumers to rebuild (like an out-of-order arrival).
    let relinked = false;
    for (const pool of recompute) {
      const splitPrefix = responseSeg !== null && skippedByPool!.has(pool) ? `${responseSeg}.` : null;
      const r = this.relink(pool, firstSeq, splitPrefix);
      if (r === 'old') outOfOrder = true;
      if (r !== 'none') relinked = true;
    }
    if (added > 0) this.trim();
    if (outOfOrder) this.epoch++;
    if (added > 0 || relinked || merged) this.changed();
    return added;
  }

  /**
   * The receive times (ms) of a response's rows that will end up below the kept heights, by pool: below the floor
   * after this response raises the current height (rows between the current floor and that one are added, then
   * trimmed, and cut there by dropRemovedFromPools).
   */
  private belowFloorByPool(templates: StratumV1Data[], isAllowed: (poolName: string) => boolean): Map<string, number[]> {
    let current = this.currentHeight;
    for (let i = 0; i < templates.length; i++) {
      const d = templates[i];
      if (!d || !Number.isInteger(d.height) || d.height <= 0 || !isAllowed(d.pool_name)) continue;
      if (this.tip !== null && d.height > this.tip + MAX_HEIGHTS_ABOVE_TIP) continue;
      if (current === null || d.height > current) current = d.height;
    }
    const out = new Map<string, number[]>();
    if (current === null) return out;
    const floor = current - this.limits.heights + 1;
    for (let i = 0; i < templates.length; i++) {
      const d = templates[i];
      if (!d || !Number.isInteger(d.height) || d.height <= 0 || d.height >= floor || !isAllowed(d.pool_name)) continue;
      const us = timestampMicros(d.received_timestamp ?? d.timestamp);
      if (us === null) continue;
      let list = out.get(d.pool_name);
      if (!list) out.set(d.pool_name, (list = []));
      list.push(Number(us) / 1000);
    }
    return out;
  }

  /** Re-derives `gapBefore` for a pool's entries: whether it changed, and on an entry added before `firstSeq`. */
  private relink(pool: string, firstSeq: number, splitPrefix: string | null = null): 'none' | 'new' | 'old' {
    const list = this.byPool.get(pool);
    if (!list) return 'none';
    let changed: 'none' | 'new' | 'old' = 'none';
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (i > 0 && splitPrefix !== null) {
        const prevSplit = splitIndex(list[i - 1].segs, splitPrefix);
        const curSplit = splitIndex(e.segs, splitPrefix);
        if (prevSplit >= 0 && curSplit > prevSplit) e.cut = true;
      }
      const gap = i > 0 && !linked(list[i - 1], e);
      if (!!e.gapBefore === gap) continue;
      if (gap) {
        e.gapBefore = true;
        if (!e.cut && !e[NO_BACKFILL]) this.gapVersion++;
      } else {
        delete e.gapBefore;
        delete e[NO_BACKFILL];
      }
      if (e.seq < firstSeq) changed = 'old';
      else if (changed === 'none') changed = 'new';
    }
    return changed;
  }

  /**
   * How many templates received within `windowMs` of the newest one still follow an unproven, backfillable gap
   * (the collectors' clock, not the viewer's). Permanent cuts (`cut`) and throttled-burst gaps (`NO_BACKFILL`)
   * are excluded: cuts cannot be filled by a history read, and bursts were deliberately throttled (#358).
   */
  pendingGaps(windowMs: number): number {
    let newest = -Infinity;
    for (const list of this.byPool.values()) {
      for (let i = 0; i < list.length; i++) if (list[i].recvMs > newest) newest = list[i].recvMs;
    }
    let n = 0;
    for (const list of this.byPool.values()) {
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e.gapBefore && !e.cut && !e[NO_BACKFILL] && e.recvMs >= newest - windowMs) n++;
      }
    }
    return n;
  }

  /**
   * Templates were missed (a throttled burst for `poolName`, or a pause or dropped stream for every pool): the live
   * stream's next template of the pool (or of each pool) starts a new run, so it follows a gap until a history read
   * covers it. Pass `{ backfill: false }` for a throttled burst so change detection still refuses to compare across
   * it without triggering GapBackfill (#358).
   */
  markGap(poolName?: string, { backfill = true }: { backfill?: boolean } = {}): void {
    if (poolName === undefined) {
      this.liveRunAll++;
      if (backfill) this.noBackfillByPool.clear();
    } else {
      this.liveRunByPool.set(poolName, (this.liveRunByPool.get(poolName) ?? 0) + 1);
      if (backfill) this.noBackfillByPool.delete(poolName);
      else this.noBackfillByPool.add(poolName);
    }
  }

  /** All entries, oldest first (receive time, then insertion order). The array is cached until the next change. */
  entries(): BufferedTemplate[] {
    if (!this.snapshot) {
      const all: BufferedTemplate[] = [];
      for (const list of this.byPool.values()) {
        for (let i = 0; i < list.length; i++) all.push(list[i]);
      }
      this.snapshot = all.sort(compareEntries);
    }
    return this.snapshot;
  }

  /** Records a merged copy on `entry`, lazily allocating `[COPIES]` only when a 2nd distinct copy arrives. */
  private recordCopy(entry: InternalEntry, item: PendingItem, live: boolean): void {
    if (!entry[COPIES] && item.source === entry[SRC] && item.recvUs === entry[RECV_US]) return;
    const copies = ensureCopies(entry);
    for (let i = 0; i < copies.length; i++) {
      const c = copies[i];
      if (c.source === item.source && c.recvUs === item.recvUs) {
        if (!c.segs.includes(item.seg)) c.segs.push(item.seg);
        if (live) c.live = true;
        return;
      }
    }
    copies.push({
      data: item.data,
      segs: [item.seg],
      live,
      recvUs: item.recvUs,
      recvMs: item.recvMs,
      timeMs: item.timeMs,
      source: item.source,
      vpn: item.vpn,
    });
  }

  /** Re-derives an entry's timing, data, segs, live flag and primary source/recvUs from `[COPIES]` after re-pairing. */
  private recomputeEntry(entry: InternalEntry): void {
    const copies = entry[COPIES];
    if (!copies || copies.length === 0) return;
    let best = copies[0];
    for (let i = 1; i < copies.length; i++) {
      if (preferCopyTiming(best, copies[i])) best = copies[i];
    }
    entry.data = best.data;
    entry.timeMs = best.timeMs;
    entry.recvMs = best.recvMs;
    entry[RECV_US] = best.recvUs;
    entry[SRC] = best.source;
    const segs: string[] = [];
    let anyLive = false;
    for (let i = 0; i < copies.length; i++) {
      const c = copies[i];
      for (let j = 0; j < c.segs.length; j++) {
        if (!segs.includes(c.segs[j])) segs.push(c.segs[j]);
      }
      if (c.live) anyLive = true;
    }
    entry.segs = segs;
    if (anyLive) entry.live = true;
    else delete entry.live;
    if (copies.length === 1) delete entry[COPIES];
  }

  /**
   * Computes whether `item` can pair with `entry` (at chronological index `entryIdx` in `candidates`), returning
   * its match score (`exact`: 1 for exact timestamp match, 0 for cross-connection within `MAX_COPY_DELTA_MS`) or null.
   */
  private pairEdge(
    item: PendingItem,
    entry: InternalEntry,
    entryIdx: number,
    lo: number,
    hi: number,
    live: boolean,
  ): { exact: number; delta: number } | null {
    if (entry[CJ] !== item.cleanJobs) return null;

    if (entry.segs.includes(item.seg)) {
      // Same observation segment: never collapse a distinct re-send (different timestamp or coinbase).
      // Only an exact idempotent re-delivery of the same notification merges into the existing entry.
      const segCopy = entry[COPIES]?.find(c => c.segs.includes(item.seg));
      const refData = segCopy ? segCopy.data : entry.data;
      const refRecvUs = segCopy ? segCopy.recvUs : entry[RECV_US];
      const sameSource = item.source === null || entrySourceRecvUs(entry, item.source) === item.recvUs;
      if (
        item.recvUs !== refRecvUs ||
        !sameSource ||
        !sameLower(item.data.coinbase1, refData.coinbase1) ||
        !sameLower(item.data.coinbase2, refData.coinbase2)
      ) {
        return null;
      }
      return { exact: 1, delta: 0 };
    }

    const prevUs = item.source !== null ? entrySourceRecvUs(entry, item.source) : undefined;
    if (prevUs !== undefined) {
      // Same connection: only an exact timestamp match can be the same notification.
      return prevUs === item.recvUs ? { exact: 1, delta: 0 } : null;
    }

    const sameRecvUs = entryHasRecvUs(entry, item.recvUs);
    if (live && entry.live && item.source === null && !sameRecvUs) {
      // Two live arrivals without connection tags at different times: distinct transmissions, not a replay.
      return null;
    }

    if (sameRecvUs) return { exact: 1, delta: 0 };

    // Cross-connection pairing must respect chronological order relative to earlier/later occurrences of this
    // segment or connection already attached to `candidates`.
    if (entryIdx <= lo || entryIdx >= hi) return null;
    const delta = Math.min(Math.abs(item.recvMs - entry.recvMs), Math.abs(item.timeMs - entry.timeMs));
    return delta <= MAX_COPY_DELTA_MS ? { exact: 0, delta } : null;
  }

  /**
   * Monotonic (order-preserving, non-crossing) DP matching of `sortedItems` against `sortedCandidates`.
   * Lexicographically maximizes (exact matches, total matched count, -total |Δt|).
   */
  private monotonicMatch<A, B>(
    sortedItems: A[],
    sortedCandidates: B[],
    edgeFn: (a: A, b: B, aIdx: number, bIdx: number) => { exact: number; delta: number } | null,
  ): { pairs: [number, number][]; score: MatchScore } {
    const k = sortedItems.length;
    const m = sortedCandidates.length;
    const zero: MatchScore = { exact: 0, count: 0, delta: 0 };
    const dp: MatchScore[][] = Array.from({ length: k + 1 }, () => Array.from({ length: m + 1 }, () => zero));
    // 0 = skip item (up), 1 = skip candidate (left), 2 = match (diag)
    const choice: Uint8Array[] = Array.from({ length: k + 1 }, () => new Uint8Array(m + 1));

    for (let i = 1; i <= k; i++) {
      for (let j = 1; j <= m; j++) {
        let best = dp[i - 1][j];
        let dir = 0;
        if (isBetterScore(dp[i][j - 1], best)) {
          best = dp[i][j - 1];
          dir = 1;
        }
        const edge = edgeFn(sortedItems[i - 1], sortedCandidates[j - 1], i - 1, j - 1);
        if (edge !== null) {
          const diag = dp[i - 1][j - 1];
          const cand: MatchScore = {
            exact: diag.exact + edge.exact,
            count: diag.count + 1,
            delta: diag.delta + edge.delta,
          };
          if (isBetterScore(cand, best)) {
            best = cand;
            dir = 2;
          }
        }
        dp[i][j] = best;
        choice[i][j] = dir;
      }
    }

    const pairs: [number, number][] = [];
    let i = k;
    let j = m;
    while (i > 0 && j > 0) {
      const dir = choice[i][j];
      if (dir === 2) {
        pairs.push([i - 1, j - 1]);
        i--;
        j--;
      } else if (dir === 0) {
        i--;
      } else {
        j--;
      }
    }
    pairs.reverse();
    return { pairs, score: dp[k][m] };
  }

  /**
   * Pairs deferred incoming items with pre-existing buffered occurrences of the same content using order-preserving
   * (non-crossing) monotonic DP (#397):
   * - Fast 1×1 path when a single incoming item faces a single same-content candidate (avoids DP allocations).
   * - Multi-occurrence batches (e.g. `[1000, 1200]` vs `[1143, 1343]`) never cross `copy_no` 1 and 2 even when
   *   cross-site lag exceeds half the re-send interval.
   * - When a sequential arrival reveals that an earlier single-item tentative match from the same connection left
   *   an earlier occurrence unmatched, all copies of that connection are re-paired monotonically against the entries'
   *   other-connection backing copies (carrying accumulated segments intact across `markGap()`, reconnect replays,
   *   and intervening history reads).
   */
  private pairOccurrences(
    items: PendingItem[],
    live: boolean,
    firstSeq: number,
  ): { matched: Map<number, InternalEntry>; rePairedPools: Set<string> } {
    const matched = new Map<number, InternalEntry>();
    const rePairedPools = new Set<string>();

    // Group deferred items by exact content (`templateKey`) so bucket fingerprint collisions never cross-match.
    const groups = new Map<string, { bk: string; sample: StratumV1Data; idxs: number[] }>();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!this.byContent.has(it.bk)) continue;
      const ck = templateKey(it.data);
      if (ck === null) continue;
      let g = groups.get(ck);
      if (!g) groups.set(ck, (g = { bk: it.bk, sample: it.data, idxs: [] }));
      g.idxs.push(i);
    }

    for (const g of groups.values()) {
      const bucket = this.byContent.get(g.bk);
      if (bucket === undefined) continue;
      // Only entries that existed BEFORE this `add()` call (`seq < firstSeq`) are pairing candidates:
      // never cross-pair against an entry inserted earlier in the same `add()` (e.g. when a below-floor
      // row splits one history batch into `hN.0` / `hN.1`).
      let candidates: InternalEntry[];
      if (Array.isArray(bucket)) {
        candidates = bucket.filter(e => e.seq < firstSeq && sameContent(e.data, g.sample));
        if (candidates.length === 0) continue;
        if (candidates.length > 1) candidates.sort(compareReceived);
      } else {
        if (bucket.seq >= firstSeq || !sameContent(bucket.data, g.sample)) continue;
        candidates = [bucket];
      }

      const sortedIdxs =
        g.idxs.length > 1
          ? g.idxs.slice().sort((a, b) => items[a].recvMs - items[b].recvMs || a - b)
          : g.idxs;

      // Fast 1×1 path (common single cross-connection overlap): no DP matrix needed.
      if (sortedIdxs.length === 1 && candidates.length === 1) {
        const itemIdx = sortedIdxs[0];
        if (this.pairEdge(items[itemIdx], candidates[0], 0, -1, 1, live) !== null) {
          matched.set(itemIdx, candidates[0]);
        }
        continue;
      }

      // Compute per-item monotonic index bounds (lo, hi) from any earlier/later occurrence already claimed by the
      // same observation segment or connection.
      const bounds = sortedIdxs.map(itemIdx => {
        const item = items[itemIdx];
        let lo = -1;
        let hi = candidates.length;
        for (let b = 0; b < candidates.length; b++) {
          const entry = candidates[b];
          if (entry[CJ] !== item.cleanJobs) continue;
          const refUs =
            entrySegRecvUs(entry, item.seg) ??
            (item.source !== null ? entrySourceRecvUs(entry, item.source) : undefined);
          if (refUs === undefined) continue;
          if (refUs < item.recvUs && b > lo) lo = b;
          else if (refUs > item.recvUs && b < hi) hi = b;
        }
        return { lo, hi };
      });

      const { pairs } = this.monotonicMatch(
        sortedIdxs,
        candidates,
        (itemIdx, entry, aPos, bPos) =>
          this.pairEdge(items[itemIdx], entry, bPos, bounds[aPos].lo, bounds[aPos].hi, live),
      );
      for (const [aPos, bPos] of pairs) {
        matched.set(sortedIdxs[aPos], candidates[bPos]);
      }

      // Sequential re-pair check keyed by connection (`source`, or untagged `seg` when absent).
      const unmatchedGroups = new Map<string, { source: string | null; seg: string; cleanJobs: boolean }>();
      for (const itemIdx of sortedIdxs) {
        if (matched.has(itemIdx)) continue;
        const it = items[itemIdx];
        const gKey = it.source !== null
          ? `src:${it.source}\0${it.cleanJobs ? 1 : 0}`
          : `seg:${it.seg}\0${it.cleanJobs ? 1 : 0}`;
        if (!unmatchedGroups.has(gKey)) {
          unmatchedGroups.set(gKey, { source: it.source, seg: it.seg, cleanJobs: it.cleanJobs });
        }
      }
      for (const group of unmatchedGroups.values()) {
        const { source, seg, cleanJobs } = group;
        const belongsToGroup = (c: CopyRecord) =>
          source !== null ? c.source === source : c.source === null && c.segs.includes(seg);
        const itemInGroup = (it: PendingItem) =>
          it.cleanJobs === cleanJobs && (source !== null ? it.source === source : it.source === null && it.seg === seg);
        const groupItems = sortedIdxs.filter(idx => itemInGroup(items[idx]));
        if (groupItems.length === 0) continue;

        const baseEntries: {
          entry: InternalEntry;
          others: CopyRecord[];
          baseTimeMs: number;
          baseRecvMs: number;
        }[] = [];
        const detachable: { entry: InternalEntry; copy: CopyRecord }[] = [];
        for (const entry of candidates) {
          if (entry[CJ] !== cleanJobs) continue;
          const copies = ensureCopies(entry);
          const rawMine = copies.filter(belongsToGroup);
          const rawOthers = copies.filter(c => !belongsToGroup(c));
          if (rawOthers.length === 0) continue;
          const mine: CopyRecord[] = [];
          const others = rawOthers.slice();
          for (const c of rawMine) {
            if (rawOthers.some(o => o.recvUs === c.recvUs)) others.push(c); // exact-recvUs lock
            else mine.push(c);
          }
          let bestOther = others[0];
          for (let i = 1; i < others.length; i++) {
            if (preferCopyTiming(bestOther, others[i])) bestOther = others[i];
          }
          baseEntries.push({ entry, others, baseTimeMs: bestOther.timeMs, baseRecvMs: bestOther.recvMs });
          for (const c of mine) detachable.push({ entry, copy: c });
        }
        if (detachable.length === 0 || baseEntries.length <= detachable.length) {
          for (const entry of candidates) {
            if (entry[COPIES] && entry[COPIES].length === 1) delete entry[COPIES];
          }
          continue;
        }

        baseEntries.sort((a, b) => a.baseRecvMs - b.baseRecvMs || a.entry.seq - b.entry.seq);

        type RePairNode =
          | { kind: 'old'; copy: CopyRecord; extraItems: number[]; recvMs: number; timeMs: number; recvUs: bigint; source: string | null }
          | { kind: 'new'; itemIdx: number; recvMs: number; timeMs: number; recvUs: bigint; source: string | null };
        const oldNodes: Extract<RePairNode, { kind: 'old' }>[] = detachable.map(d => ({
          kind: 'old',
          copy: d.copy,
          extraItems: [],
          recvMs: d.copy.recvMs,
          timeMs: d.copy.timeMs,
          recvUs: d.copy.recvUs,
          source: d.copy.source,
        }));
        const newNodes: Extract<RePairNode, { kind: 'new' }>[] = [];
        let distinctMatchedNew = 0;
        for (const itemIdx of groupItems) {
          const it = items[itemIdx];
          const existingOld = oldNodes.find(n => n.recvUs === it.recvUs);
          if (existingOld) {
            existingOld.extraItems.push(itemIdx);
          } else {
            if (matched.has(itemIdx)) distinctMatchedNew++;
            newNodes.push({
              kind: 'new',
              itemIdx,
              recvMs: it.recvMs,
              timeMs: it.timeMs,
              recvUs: it.recvUs,
              source: it.source,
            });
          }
        }
        const oldMatched = oldNodes.length + distinctMatchedNew;
        const nodes: RePairNode[] = [...oldNodes, ...newNodes].sort((a, b) => a.recvMs - b.recvMs);

        const rep = this.monotonicMatch(nodes, baseEntries, (node, base) => {
          const sameSourceOther = node.source !== null && base.others.some(
            c => c.source === node.source && c.recvUs !== node.recvUs,
          );
          if (sameSourceOther) return null;
          if (base.others.some(c => c.recvUs === node.recvUs)) return { exact: 1, delta: 0 };
          const delta = Math.min(Math.abs(node.recvMs - base.baseRecvMs), Math.abs(node.timeMs - base.baseTimeMs));
          return delta <= MAX_COPY_DELTA_MS ? { exact: 0, delta } : null;
        });

        const pairedOld = rep.pairs.filter(([nPos]) => nodes[nPos].kind === 'old').length;
        if (rep.score.count <= oldMatched || pairedOld < oldNodes.length) {
          for (const entry of candidates) {
            if (entry[COPIES] && entry[COPIES].length === 1) delete entry[COPIES];
          }
          continue;
        }

        for (const d of detachable) {
          const copies = d.entry[COPIES];
          if (!copies) continue;
          const pos = copies.indexOf(d.copy);
          if (pos >= 0) copies.splice(pos, 1);
        }
        for (const itemIdx of groupItems) matched.delete(itemIdx);
        for (const [nPos, bPos] of rep.pairs) {
          const node = nodes[nPos];
          const target = baseEntries[bPos];
          if (node.kind === 'old') {
            ensureCopies(target.entry).push(node.copy);
            for (const itemIdx of node.extraItems) matched.set(itemIdx, target.entry);
          } else {
            matched.set(node.itemIdx, target.entry);
          }
        }
        for (const base of baseEntries) {
          this.recomputeEntry(base.entry);
          rePairedPools.add(base.entry.data.pool_name);
        }
      }
    }
    return { matched, rePairedPools };
  }

  clear(): void {
    this.count = 0;
    this.byContent.clear();
    this.byPool.clear();
    this.pendingCutByPool.clear();
    this.noBackfillByPool.clear();
    this.maxTemplateHeight = null;
    this.epoch++;
    this.changed();
  }

  private removeEntry(entry: InternalEntry): void {
    if (entry[DEAD]) return;
    entry[DEAD] = true;
    this.count--;
    const bucket = this.byContent.get(entry[BK]);
    if (bucket === entry) {
      this.byContent.delete(entry[BK]);
    } else if (Array.isArray(bucket)) {
      const i = bucket.indexOf(entry);
      if (i >= 0) bucket.splice(i, 1);
      if (bucket.length === 0) this.byContent.delete(entry[BK]);
      else if (bucket.length === 1) this.byContent.set(entry[BK], bucket[0]);
    }
  }

  /** Lowest height kept, or null while the current height is unknown. */
  private heightFloor(): number | null {
    const current = this.currentHeight;
    return current === null ? null : current - this.limits.heights + 1;
  }

  private trim(): void {
    const floor = this.heightFloor();
    let removed = false;
    if (floor !== null) {
      for (const list of this.byPool.values()) {
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          if (entry.data.height < floor) {
            this.removeEntry(entry);
            removed = true;
          }
        }
      }
    }
    if (this.count > this.limits.maxRows) {
      const oldestFirst: InternalEntry[] = [];
      for (const list of this.byPool.values()) {
        for (let i = 0; i < list.length; i++) {
          if (!list[i][DEAD]) oldestFirst.push(list[i]);
        }
      }
      oldestFirst.sort(compareEntries);
      const dropCount = this.count - this.limits.maxRows;
      for (let i = 0; i < dropCount; i++) {
        this.removeEntry(oldestFirst[i]);
      }
      removed = true;
    }
    if (removed) {
      this.dropRemovedFromPools();
      this.recomputeMaxHeight();
    }
  }

  /**
   * Drops evicted entries from the per-pool lists. The first entry kept after a dropped one (with one kept before it)
   * is cut: what was between it and its new neighbour is gone, so the two aren't compared.
   */
  private dropRemovedFromPools(): void {
    let reflagged = false;
    for (const [pool, list] of this.byPool) {
      const kept: InternalEntry[] = [];
      let dropped = false;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e[DEAD]) {
          dropped = true;
          continue;
        }
        if (dropped && kept.length > 0) {
          e.cut = true;
          if (!e.gapBefore) {
            e.gapBefore = true;
            reflagged = true;
          }
        }
        dropped = false;
        kept.push(e);
      }
      if (kept.length === 0) this.byPool.delete(pool);
      else if (kept.length !== list.length) this.byPool.set(pool, kept);
    }
    // A flag changed on an entry already handed out: consumers rebuild.
    if (reflagged) this.epoch++;
  }

  private recomputeMaxHeight(): void {
    let max: number | null = null;
    for (const list of this.byPool.values()) {
      for (let i = 0; i < list.length; i++) {
        const h = list[i].data.height;
        if (max === null || h > max) max = h;
      }
    }
    this.maxTemplateHeight = max;
  }

  private changed(): void {
    this.snapshot = null;
    this.version++;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Per-visual "recent" rules. Inputs are entries() (oldest first); outputs stay oldest first.
// ---------------------------------------------------------------------------------------------------------------

type PoolFilter = (poolName: string) => boolean;

/**
 * Table and Sankey: each pool's latest template (by receive time) at or above `minHeight`, which is what the live
 * stream would have left them showing.
 */
export function latestPerPool(
  entries: BufferedTemplate[],
  { minHeight, isPoolVisible }: { minHeight?: number | null; isPoolVisible?: PoolFilter } = {},
): BufferedTemplate[] {
  const latest = new Map<string, BufferedTemplate>();
  for (const entry of entries) {
    if (minHeight !== undefined && minHeight !== null && entry.data.height < minHeight) continue;
    if (isPoolVisible && !isPoolVisible(entry.data.pool_name)) continue;
    const prev = latest.get(entry.data.pool_name);
    if (!prev || compareEntries(entry, prev) > 0) latest.set(entry.data.pool_name, entry);
  }
  return Array.from(latest.values()).sort(compareEntries);
}

/**
 * Timing chart: everything received at or after `cutoffMs`, plus each pool's last template before it (the chart
 * draws a bar from each template to the next, so the bar crossing the left edge needs its start).
 */
export function chartWindow(
  entries: BufferedTemplate[],
  cutoffMs: number,
  { isPoolVisible }: { isPoolVisible?: PoolFilter } = {},
): BufferedTemplate[] {
  const lastBefore = new Map<string, BufferedTemplate>();
  const inWindow: BufferedTemplate[] = [];
  for (const entry of entries) {
    if (isPoolVisible && !isPoolVisible(entry.data.pool_name)) continue;
    if (entry.timeMs >= cutoffMs) {
      inWindow.push(entry);
    } else {
      lastBefore.set(entry.data.pool_name, entry);
    }
  }
  return [...lastBefore.values(), ...inWindow].sort(compareEntries);
}
