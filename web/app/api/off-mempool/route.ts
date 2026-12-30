import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/offMempoolRoute.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getBestTipHeight } from "../../../lib/db/unknown-parents";
import {
  getChainBlocks,
  getMempoolSyncs,
  getOffPositions,
  getRecordedBlocks,
  getRecordFrom,
  getResyncTimes,
  RESYNC_CHUNK_MS,
  RESYNC_CHUNK_TIMEOUT_MS,
  RESYNC_LOOKBACK_MS,
} from "../../../lib/db/off-mempool";
import {
  AFTER_GAP_BLOCKS,
  DEFAULT_OFF_RANGE,
  OFF_MEMPOOL_RANGES,
  OFF_RANGE_BLOCKS,
  assembleOffMempool,
  leadIn,
  positionRuns,
  type OffMempoolRange,
  type OffRow,
} from "../../../lib/offMempool";
import { getTemplateProviderInputs } from "../../../lib/db/template-providers";
import { blockProviders, ownCreatorPrefixes, type GroupKind } from "../../../lib/templateProviders";

export const dynamic = "force-dynamic";

/**
 * Off-mempool share per block (#328): of each active-chain block's non-coinbase transactions, how many our node never
 * had in its mempool before the block connected (mempool_blocks / mempool_offmempool). Read-only, over a range in
 * Bitcoin time: the last 1 (default, 2,016 blocks), 6, or 26 difficulty epochs below our tip, or all history, and
 * never below the first block the recorder wrote (record_from): earlier blocks have no data, not zero.
 *
 *   GET /api/off-mempool[?range=1e|6e|26e|all]
 *       { enabled, supported, range, tip_height, from_height, record_from, after_gap_blocks, policy_split: false,
 *         resync_checked, generated_at (ms),
 *         rows: [height, miner, transactions excl. the coinbase | null, off-mempool (null unless measured) | null,
 *                state, header time (s)][] }
 *       state (lib/offMempool.ts OFF_STATE): 0 measured; no data: 1 missed (no recorder row), 2 unchecked (written
 *       while not synced), 3 after a recorder gap, 4 coinbase only.
 *       policy_split: false because per-transaction Bitcoin Core default-relay-policy classification is not yet stored
 *       in the database; the counts are the combined share never in our node's mempool.
 *       resync_checked: true when all 5-day resync chunks covering the range (plus the 15-day lookback) were scanned;
 *       false while a cold single-flight scan is still warming up or a chunk timed out (returned with Cache-Control:
 *       no-store so clients refresh once the background scan completes, never 500).
 *       providers: { name, kind (producer | miner | other), pools (by blocks, most first) }[]: the template providers
 *       as the Template providers "All" pie groups them (lib/templateProviders.ts blockProviders, one rule), and
 *       row_provider: per row, its index in providers (null: the block's epoch isn't counted, or the counts aren't there).
 *   GET /api/off-mempool?height=<n>
 *       { height, runs: [first, last][] }: the positions (1 = first after the coinbase) of the off-mempool
 *       transactions of the active-chain block at that height, as runs of consecutive positions.
 *
 * Blocks are shown with their miner, excluded pools too: a block's miner and its template provider are history
 * (lib/poolBlacklist.ts). Summaries use true single-flight stale-while-revalidate per range (SUMMARY_MS); sync times
 * come directly from `mempool_syncs` (#331) for all history from its first recorded sync onward, with a backwards-
 * compatible fallback to bounded 5-day `first_seen` chunk scans of `mempool_txs` (`removed_src = 'resync'`) for
 * earlier history before `mempool_syncs` began (caching immutable chunks > 15 days old forever); template providers
 * refresh every PROVIDERS_MS.
 */
const SUMMARY_MS = 60_000;
const SYNCS_MS = 10 * 60_000;
const RESYNC_COLD_WAIT_MS = 3_500;            // cap cold HTTP wait so cold requests finish well under 5 s
const PROVIDERS_MS = 5 * 60_000;              // like /api/template-providers

export interface OffMempoolResponse {
  enabled: true;
  supported: true;
  range: OffMempoolRange;
  tip_height: number | null;
  from_height: number | null;
  record_from: number | null;
  after_gap_blocks: number;
  policy_split: false;
  resync_checked: boolean;
  generated_at: number;
  rows: OffRow[];
  providers: { name: string; kind: GroupKind; pools: string[] }[];
  row_provider: (number | null)[];
}

interface SwrEntry<T> {
  at: number;
  promise: Promise<T>;
  settled: T | null;
}

interface ResyncState {
  /** Immutable 5-day first_seen buckets (key = floor(startMs / RESYNC_CHUNK_MS)) older than 15 days: scanned once. */
  immutableChunks: Map<number, number[]>;
  /** Resync timestamps discovered from the active (<= 15-day) tail. */
  tailTimes: number[];
  /** Watermark (ms) up to which removed_at has been scanned on the active tail; null before first scan. */
  checkedUntilMs: number | null;
  /** Wall-clock ms when the active tail was last scanned. */
  checkedAt: number;
  /** Single-flight queue: at most one resync scan runs at any instant across all ranges and requests. */
  inflight: Promise<void> | null;
}

interface Store {
  summaries: Map<OffMempoolRange, SwrEntry<OffMempoolResponse>>;
  providers: Map<string, SwrEntry<ReturnType<typeof blockProviders>>>;
  resyncs: ResyncState;
}

const g = globalThis as unknown as { __offMempool?: Store };
function store(): Store {
  return (g.__offMempool ??= {
    summaries: new Map(),
    providers: new Map(),
    resyncs: {
      immutableChunks: new Map(),
      tailTimes: [],
      checkedUntilMs: null,
      checkedAt: 0,
      inflight: null,
    },
  });
}

/**
 * True single-flight stale-while-revalidate: stores the pending entry in `map` synchronously before `read()` executes,
 * so concurrent cold requests always share one promise and never stampede the 5-connection DB pool.
 * Optional `shouldCache` lets transient partial answers (e.g. `resync_checked: false`) avoid pinning the cache.
 */
function swr<K, T>(
  map: Map<K, SwrEntry<T>>,
  key: K,
  ttl: number,
  read: () => Promise<T>,
  shouldCache: (v: T) => boolean = () => true,
): Promise<T> {
  const now = Date.now();
  const current = map.get(key);
  if (current && now - current.at <= ttl) {
    return current.settled !== null ? Promise.resolve(current.settled) : current.promise;
  }
  const previous = current?.settled ?? null;
  const promise = Promise.resolve().then(read);
  const entry: SwrEntry<T> = { at: now, settled: previous, promise };
  map.set(key, entry);
  promise.then(
    (value) => {
      if (map.get(key) !== entry) return;
      if (shouldCache(value)) {
        entry.settled = value;
      } else if (previous !== null) {
        map.set(key, { at: 0, promise: Promise.resolve(previous), settled: previous });
      } else {
        map.delete(key);
      }
    },
    () => {
      if (map.get(key) === entry) {
        if (previous !== null) map.set(key, { at: 0, promise: Promise.resolve(previous), settled: previous });
        else map.delete(key);
      }
    },
  );
  return previous !== null ? Promise.resolve(previous) : entry.promise;
}

function mergeSorted(lists: readonly (readonly number[])[]): number[] {
  const s = new Set<number>();
  for (const list of lists) for (const x of list) s.add(x);
  return [...s].sort((a, b) => a - b);
}

/** Historical 5-day first_seen chunk ids strictly before `activeBoundaryMs` (and capped by `beforeMs` when set). */
function historicalChunkIds(sinceMs: number, activeBoundaryMs: number, beforeMs?: number): number[] {
  const lookbackStart = Math.max(0, sinceMs - RESYNC_LOOKBACK_MS);
  const upperMs = beforeMs !== undefined ? Math.min(activeBoundaryMs, beforeMs) : activeBoundaryMs;
  if (lookbackStart >= upperMs) return [];
  const firstId = Math.floor(lookbackStart / RESYNC_CHUNK_MS);
  const lastId = Math.min(
    Math.floor(activeBoundaryMs / RESYNC_CHUNK_MS) - 1,
    Math.floor((upperMs - 1) / RESYNC_CHUNK_MS),
  );
  const out: number[] = [];
  // newest-first so recent history fills first
  for (let id = lastId; id >= firstId; id--) out.push(id);
  return out;
}

function collectCachedResyncs(
  rs: ResyncState,
  sinceMs: number,
  histIds: readonly number[],
  beforeMs?: number,
): number[] {
  const lists: (readonly number[])[] = [rs.tailTimes];
  for (const id of histIds) {
    const chunk = rs.immutableChunks.get(id);
    if (chunk) lists.push(chunk);
  }
  return mergeSorted(lists).filter((t) => t >= sinceMs && (beforeMs === undefined || t < beforeMs));
}

/** Split `[fromMs, toMs)` into bounded 5-day `[start, end)` chunks (final chunk omits `end` when `openEnd` is true). */
function tailChunks(fromMs: number, toMs: number, openEnd: boolean): { start: number; end?: number }[] {
  const out: { start: number; end?: number }[] = [];
  if (fromMs >= toMs) {
    return [{ start: fromMs, end: openEnd ? undefined : toMs }];
  }
  for (let s = fromMs; s < toMs; s += RESYNC_CHUNK_MS) {
    const next = s + RESYNC_CHUNK_MS;
    if (next >= toMs) out.push({ start: s, end: openEnd ? undefined : toMs });
    else out.push({ start: s, end: next });
  }
  return out;
}

/**
 * Legacy fallback: resync timestamps inferred from `mempool_txs` (`removed_src = 'resync'`) in `[sinceMs, beforeMs)`,
 * backed by:
 *  - immutable 5-day `first_seen` bucket cache for history older than 15 days (never rescanned once loaded);
 *  - active 15-day tail refreshed every SYNCS_MS with full RESYNC_LOOKBACK_MS (15-day) `first_seen` lookback
 *    in bounded 5-day chunks (frozen once scanned up to `beforeMs` when `mempool_syncs` covers everything after);
 *  - strict single-flight serialization (at most 1 pool connection used at any instant);
 *  - bounded cold wait (RESYNC_COLD_WAIT_MS) + non-fatal timeout/error handling returning `checked: false` instead of 500.
 */
async function legacyResyncTimesSince(
  sinceMs: number,
  beforeMs?: number,
): Promise<{ times: number[]; checked: boolean }> {
  const rs = store().resyncs;
  const now = Date.now();
  // Chunk-aligned boundary <= now - 15 days: every chunk strictly before it is fully immutable.
  const activeBoundaryMs = Math.floor(Math.max(0, now - RESYNC_LOOKBACK_MS) / RESYNC_CHUNK_MS) * RESYNC_CHUNK_MS;
  const histIds = historicalChunkIds(sinceMs, activeBoundaryMs, beforeMs);
  const needTail = beforeMs === undefined || beforeMs > activeBoundaryMs;

  const missingHist = () => histIds.filter((id) => !rs.immutableChunks.has(id));
  const tailFresh = () => {
    if (!needTail) return true;
    if (rs.checkedUntilMs === null) return false;
    if (beforeMs !== undefined) return rs.checkedUntilMs >= beforeMs;
    return Date.now() - rs.checkedAt <= SYNCS_MS;
  };

  if (missingHist().length === 0 && tailFresh()) {
    return { times: collectCachedResyncs(rs, sinceMs, histIds, beforeMs), checked: true };
  }

  let scanError = false;
  // Chain onto any running scan synchronously before awaiting so concurrent callers never stampede.
  const prev = rs.inflight ?? Promise.resolve();
  const work = prev.then(async () => {
    const readAt = Date.now();
    // 1. Refresh active tail with FULL 15-day first_seen lookback (covers arbitrarily long recorder downtimes).
    if (needTail && !tailFresh()) {
      const removedFrom = rs.checkedUntilMs ?? Math.min(activeBoundaryMs, sinceMs);
      const tailFrom = rs.checkedUntilMs === null
        ? Math.min(activeBoundaryMs, Math.max(0, sinceMs - RESYNC_LOOKBACK_MS))
        : Math.max(0, rs.checkedUntilMs - RESYNC_LOOKBACK_MS);
      const tailEnd = beforeMs !== undefined ? Math.min(beforeMs, readAt) : readAt;
      const chunks = tailChunks(tailFrom, tailEnd, beforeMs === undefined);
      const found: number[][] = [rs.tailTimes];
      let tailOk = true;
      for (const ch of chunks) {
        try {
          found.push(
            await getResyncTimes(removedFrom, ch.start, beforeMs, {
              firstSeenToMs: ch.end,
              timeoutMs: RESYNC_CHUNK_TIMEOUT_MS,
            }),
          );
        } catch (err) {
          tailOk = false;
          scanError = true;
          console.error("Off-mempool active-tail resync scan chunk failed:", err);
          break;
        }
      }
      if (tailOk) {
        rs.tailTimes = mergeSorted(found);
        rs.checkedUntilMs = beforeMs !== undefined ? Math.max(rs.checkedUntilMs ?? 0, beforeMs) : readAt;
        rs.checkedAt = readAt;
      }
    }

    // 2. Fill any missing immutable 5-day historical chunks needed for this range (newest-first, never rescanned).
    const todo = histIds.filter((id) => !rs.immutableChunks.has(id));
    for (const id of todo) {
      const cStart = id * RESYNC_CHUNK_MS;
      const cEnd = cStart + RESYNC_CHUNK_MS;
      try {
        const chunkTimes = await getResyncTimes(cStart, cStart, undefined, {
          firstSeenToMs: cEnd,
          timeoutMs: RESYNC_CHUNK_TIMEOUT_MS,
        });
        rs.immutableChunks.set(id, chunkTimes);
      } catch (err) {
        scanError = true;
        console.error(`Off-mempool historical resync chunk ${id} failed:`, err);
        break;
      }
    }
  });

  const tracked = work.finally(() => {
    if (rs.inflight === tracked) rs.inflight = null;
  });
  rs.inflight = tracked;

  // Wait up to RESYNC_COLD_WAIT_MS so cold HTTP requests stay fast while the single-flight scan finishes in background.
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = await Promise.race([
    tracked.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), RESYNC_COLD_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);

  const complete = !timedOut && !scanError && missingHist().length === 0 && tailFresh();
  return { times: collectCachedResyncs(rs, sinceMs, histIds, beforeMs), checked: complete };
}

/**
 * Sync completion timestamps at or after `sinceMs`: reads explicit rows from `mempool_syncs` (#331) directly, and
 * falls back to scanning `mempool_txs` (`removed_src = 'resync'`) only for history strictly before `mempool_syncs`
 * began (or when `mempool_syncs` is empty / not yet migrated).
 */
async function resyncTimesSince(sinceMs: number): Promise<{ times: number[]; checked: boolean }> {
  const direct = await getMempoolSyncs(sinceMs);
  if (direct.firstSyncMs !== null && sinceMs >= direct.firstSyncMs) {
    return { times: direct.times, checked: true };
  }
  const legacy = await legacyResyncTimesSince(sinceMs, direct.firstSyncMs ?? undefined);
  return {
    times: mergeSorted([legacy.times, direct.times]),
    checked: legacy.checked,
  };
}

/** Each row's template provider (all history counted, excluded pools too: a block's provider is history). */
async function providersOf(rows: OffRow[]): Promise<Pick<OffMempoolResponse, "providers" | "row_provider">> {
  let bp: ReturnType<typeof blockProviders> = null;
  try {
    bp = await swr(store().providers, "all", PROVIDERS_MS, async () =>
      blockProviders({ ...(await getTemplateProviderInputs([])), ownCreatorPrefixes: ownCreatorPrefixes() }));
  } catch (error: unknown) {
    // the template_set tables aren't there yet (migration pending): no providers, the rows still stand
    if ((error as { code?: string })?.code !== "42P01") throw error;
  }
  const providers: OffMempoolResponse["providers"] = [];
  const index = new Map<string, number>();
  const row_provider = rows.map((r) => {
    const key = bp?.keyOf.get(r[0]);
    const group = key === undefined ? undefined : bp!.groups.get(key);
    if (key === undefined || !group) return null;
    if (!index.has(key)) {
      index.set(key, providers.length);
      providers.push({
        name: group.name,
        kind: group.kind,
        pools: group.kind === "miner" ? group.via.map(([p]) => p) : group.pools,
      });
    }
    return index.get(key)!;
  });
  return { providers, row_provider };
}

async function summary(range: OffMempoolRange): Promise<OffMempoolResponse> {
  const [tip, recordFrom] = await Promise.all([getBestTipHeight(), getRecordFrom()]);
  const base = {
    enabled: true as const,
    supported: true as const,
    range,
    tip_height: tip,
    record_from: recordFrom,
    after_gap_blocks: AFTER_GAP_BLOCKS,
    policy_split: false as const,
    generated_at: Date.now(),
  };
  const none = { resync_checked: true, rows: [], providers: [], row_provider: [] };
  if (tip === null || recordFrom === null) return { ...base, from_height: tip, ...none };
  const blocks = OFF_RANGE_BLOCKS[range];
  const fromHeight = blocks === null ? recordFrom : Math.max(0, tip - blocks + 1);
  const from = Math.max(fromHeight, recordFrom);
  if (from > tip) return { ...base, from_height: fromHeight, ...none };
  const lo = leadIn(from, recordFrom);
  const [chain, recorded] = await Promise.all([getChainBlocks(lo, tip), getRecordedBlocks(lo, tip)]);
  let firstSeen = Infinity;
  for (const r of recorded.values()) firstSeen = Math.min(firstSeen, r.seen_ms);
  const resync = Number.isFinite(firstSeen) ? await resyncTimesSince(firstSeen) : { times: [], checked: true };
  const rows = assembleOffMempool(chain, recorded, resync.times, recordFrom, from);
  return { ...base, from_height: fromHeight, resync_checked: resync.checked, rows, ...(await providersOf(rows)) };
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (!enableHistoricalData) return NextResponse.json({ enabled: false, supported: false });
  try {
    const height = params.get("height");
    if (height !== null) {
      const h = Number(height);
      if (!/^\d{1,10}$/.test(height) || h > 2_147_483_647) {
        return NextResponse.json({ error: "height must be a block height" }, { status: 400 });
      }
      return NextResponse.json(
        { height: h, runs: positionRuns(await getOffPositions(h)) },
        { headers: { "Cache-Control": "public, max-age=60" } },
      );
    }
    const range = (params.get("range") ?? DEFAULT_OFF_RANGE) as OffMempoolRange;
    if (!OFF_MEMPOOL_RANGES.includes(range)) {
      return NextResponse.json({ error: `range must be one of ${OFF_MEMPOOL_RANGES.join(", ")}` }, { status: 400 });
    }
    const body = await swr(store().summaries, range, SUMMARY_MS, () => summary(range), (v) => v.resync_checked);
    return NextResponse.json(body, {
      headers: { "Cache-Control": body.resync_checked ? "public, max-age=60" : "no-store" },
    });
  } catch (error: unknown) {
    console.error("Error reading off-mempool blocks:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
