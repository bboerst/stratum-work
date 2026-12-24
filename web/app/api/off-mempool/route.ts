import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/offMempoolRoute.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getBestTipHeight } from "../../../lib/db/unknown-parents";
import {
  getChainBlocks,
  getOffPositions,
  getRecordedBlocks,
  getRecordFrom,
  getResyncTimes,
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
 *         generated_at (ms),
 *         rows: [height, miner, transactions excl. the coinbase | null, off-mempool (null unless measured) | null,
 *                state, header time (s)][] }
 *       state (lib/offMempool.ts OFF_STATE): 0 measured; no data: 1 missed (no recorder row), 2 unchecked (written
 *       while not synced), 3 after a recorder gap, 4 coinbase only.
 *       policy_split: false because per-transaction Bitcoin Core default-relay-policy classification is not yet stored
 *       in the database; the counts are the combined share never in our node's mempool.
 *       providers: { name, kind (producer | miner | other), pools (by blocks, most first) }[]: the template providers
 *       as the Template providers "All" pie groups them (lib/templateProviders.ts blockProviders, one rule), and
 *       row_provider: per row, its index in providers (null: the block's epoch isn't counted, or the counts aren't there).
 *   GET /api/off-mempool?height=<n>
 *       { height, runs: [first, last][] }: the positions (1 = first after the coinbase) of the off-mempool
 *       transactions of the active-chain block at that height, as runs of consecutive positions.
 *
 * Blocks are shown with their miner, excluded pools too: a block's miner and its template provider are history
 * (lib/poolBlacklist.ts). Summaries use stale-while-revalidate per range (SUMMARY_MS); resync times are kept in an
 * incremental process-wide watermark cache (SYNCS_MS, scanning only the recent tail after cold start); template
 * providers refresh every PROVIDERS_MS.
 */
const SUMMARY_MS = 60_000;
const SYNCS_MS = 10 * 60_000;
const RESYNC_TAIL_OVERLAP_MS = 60 * 60_000;   // 1-hour overlap on incremental tail refresh (~5 ms indexed scan)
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

interface ResyncCache {
  floorMs: number;
  checkedUntilMs: number;
  checkedAt: number;
  times: number[];
}

interface Store {
  summaries: Map<OffMempoolRange, SwrEntry<OffMempoolResponse>>;
  providers: Map<string, SwrEntry<ReturnType<typeof blockProviders>>>;
  resyncs: ResyncCache | null;
  resyncInflight: Promise<number[]> | null;
}

const g = globalThis as unknown as { __offMempool?: Store };
function store(): Store {
  return (g.__offMempool ??= {
    summaries: new Map(),
    providers: new Map(),
    resyncs: null,
    resyncInflight: null,
  });
}

function swr<K, T>(map: Map<K, SwrEntry<T>>, key: K, ttl: number, read: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const current = map.get(key);
  if (current && now - current.at <= ttl) return current.settled !== null ? Promise.resolve(current.settled) : current.promise;
  const previous = current?.settled ?? null;
  const entry: SwrEntry<T> = { at: now, settled: previous, promise: read() };
  entry.promise.then(
    (value) => { entry.settled = value; },
    () => {
      if (map.get(key) === entry) {
        if (previous !== null) map.set(key, { at: 0, promise: Promise.resolve(previous), settled: previous });
        else map.delete(key);
      }
    },
  );
  map.set(key, entry);
  return previous !== null ? Promise.resolve(previous) : entry.promise;
}

function mergeSorted(a: readonly number[], b: readonly number[]): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

/**
 * Resync timestamps at or after `sinceMs`, backed by a process-wide watermark cache so steady-state refreshes only
 * probe the recent tail of mempool_txs (via mempool_txs_first_seen_idx) instead of rescanning full history.
 */
async function resyncTimesSince(sinceMs: number): Promise<number[]> {
  const s = store();
  const now = Date.now();
  const c = s.resyncs;
  if (c && sinceMs >= c.floorMs && now - c.checkedAt <= SYNCS_MS) {
    return c.times.filter((t) => t >= sinceMs);
  }
  if (s.resyncInflight) {
    await s.resyncInflight;
    const after = s.resyncs;
    if (after && sinceMs >= after.floorMs && Date.now() - after.checkedAt <= SYNCS_MS) {
      return after.times.filter((t) => t >= sinceMs);
    }
  }
  const run = (async (): Promise<number[]> => {
    const cur = s.resyncs;
    const readAt = Date.now();
    if (!cur) {
      const times = await getResyncTimes(sinceMs, sinceMs - RESYNC_LOOKBACK_MS);
      s.resyncs = { floorMs: sinceMs, checkedUntilMs: readAt, checkedAt: readAt, times };
      return times;
    }
    let times = cur.times;
    let floorMs = cur.floorMs;
    let checkedUntilMs = cur.checkedUntilMs;
    let checkedAt = cur.checkedAt;
    if (sinceMs < floorMs) {
      const older = await getResyncTimes(sinceMs, sinceMs - RESYNC_LOOKBACK_MS, floorMs);
      times = mergeSorted(times, older);
      floorMs = sinceMs;
    }
    if (readAt - checkedAt > SYNCS_MS) {
      const tail = await getResyncTimes(checkedUntilMs, Math.max(0, checkedUntilMs - RESYNC_TAIL_OVERLAP_MS));
      times = mergeSorted(times, tail);
      checkedUntilMs = readAt;
      checkedAt = readAt;
    }
    s.resyncs = { floorMs, checkedUntilMs, checkedAt, times };
    return times;
  })();
  s.resyncInflight = run;
  try {
    const all = await run;
    return all.filter((t) => t >= sinceMs);
  } finally {
    if (s.resyncInflight === run) s.resyncInflight = null;
  }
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
  const none = { rows: [], providers: [], row_provider: [] };
  if (tip === null || recordFrom === null) return { ...base, from_height: tip, ...none };
  const blocks = OFF_RANGE_BLOCKS[range];
  const fromHeight = blocks === null ? recordFrom : Math.max(0, tip - blocks + 1);
  const from = Math.max(fromHeight, recordFrom);
  if (from > tip) return { ...base, from_height: fromHeight, ...none };
  const lo = leadIn(from, recordFrom);
  const [chain, recorded] = await Promise.all([getChainBlocks(lo, tip), getRecordedBlocks(lo, tip)]);
  let firstSeen = Infinity;
  for (const r of recorded.values()) firstSeen = Math.min(firstSeen, r.seen_ms);
  const syncs = Number.isFinite(firstSeen) ? await resyncTimesSince(firstSeen) : [];
  const rows = assembleOffMempool(chain, recorded, syncs, recordFrom, from);
  return { ...base, from_height: fromHeight, rows, ...(await providersOf(rows)) };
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
    const body = await swr(store().summaries, range, SUMMARY_MS, () => summary(range));
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    console.error("Error reading off-mempool blocks:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
