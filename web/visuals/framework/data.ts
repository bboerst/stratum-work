"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnectionRows, useGlobalDataStream, useTemplateBuffer } from "@/lib/DataStreamContext";
import { StreamDataType, type StratumV1Data } from "@/lib/types";
import { fetchWithRetry } from "@/lib/fetchRetry";
import type { Block } from "@/types/blockTypes";
import { bucketOf, creditCoverage, type BlockCredit } from "@/lib/blockProviders";
import { bucketsToFetch, mergeBlocks, tipPools, type BucketState } from "@/lib/stripBlocks";
import { usePoolFilter } from "@/components/PoolFilterContext";
import { latestPerPool, type BufferedTemplate } from "@/lib/templateBuffer";
import type { ConnectionRow } from "@/lib/connectionRows";
import type { SortedRow } from "@/types/tableTypes";
import { realtimeRowKey, useTableData } from "@/hooks/useTableData";
import { useLatencyAdjusted } from "@/components/TimingDisplayContext";
import { effectiveTimestamp } from "@/utils/latency";
import { templateTimeMs } from "@/lib/txFeeRates";
import type { FeedShare, FeedShares } from "@/lib/feedShares";
import type { GroupColumn, TemplateProviders } from "@/lib/templateProviders";
import type { HeightDigest } from "@/lib/heightDigest";
import type { BlockMatches, StaleBlockMatches } from "@/lib/blockTemplateMatches";
import { rateLimitedMessage } from "@/lib/rateLimited";
import { tableLatencySettingKey } from "@/utils/latencySettingKey";
import type { ForkEpisode } from "@/lib/forksPage";
import type { ForkLanes } from "@/lib/forkLanes";
import type { ArrivalBlock } from "@/lib/forkTimelineAxis";
import { TemplateChangeTracker } from "@/utils/templateChangeDetection";
import { changeEvent, pushEvents, type ChangeEvent } from "@/lib/changeFeed";
import type { ReportedHashrate } from "@/lib/reportedHashrate";
import type { FeeRevenue } from "@/lib/feeRevenue";
import type { Connections } from "@/lib/connections";
import type { CoinbaseIdentityResponse } from "@/lib/coinbaseIdentity";
import type { CoverageRange, CoverageResponse } from "@/lib/coverage";
import type { OffMempoolRange, OffRow } from "@/lib/offMempool";
import type { TemplateTopRange, TemplateTopResponse } from "@/lib/templateTop";
import type { DeliverySpreadResponse, DeliverySpreadWindow } from "@/lib/deliverySpread";
import type { ProvidersEvidence } from "@/lib/providersEvidence";
import type { VersionBitsRange, VersionBitsResponse } from "@/lib/versionBits";
import type { TipDisagreement } from "@/lib/tipDisagreement";

// The data layer visuals use (#157). It wraps the shared template buffer (live stream + history prefill, flood
// protection and the pool blacklist already applied server side) and the viewer's pool filter, so no visual talks
// to the stream or the APIs directly. More hooks (blocks, tip, history by height range) are added here, not in
// visuals.

export interface TemplatesView {
  /** Bitcoin templates the viewer has selected pools for, oldest first. */
  templates: BufferedTemplate[];
  currentHeight: number | null;
  tipHeight: number | null;
  /** True until the history prefill has finished (or was skipped): "no data yet" isn't "no data". */
  loading: boolean;
}

/**
 * Recent templates. `heights` keeps only the last N heights ending at the current one (the buffer holds 3).
 * The result only changes when the buffer does, so it's safe to derive memoized data from it.
 */
export function useTemplates({ heights }: { heights?: number } = {}): TemplatesView {
  const { entries, currentHeight, tipHeight, prefill } = useTemplateBuffer();
  const { isPoolVisible } = usePoolFilter();
  const templates = useMemo(() => {
    const minHeight = heights && currentHeight !== null ? currentHeight - heights + 1 : null;
    return entries.filter(
      (e) => (minHeight === null || e.data.height >= minHeight) && isPoolVisible(e.data.pool_name)
    );
  }, [entries, currentHeight, heights, isPoolVisible]);
  return {
    templates,
    currentHeight,
    tipHeight,
    loading: prefill.status === "pending" || prefill.status === "loading",
  };
}

// --- blocks (the redesign's blocks strip, #441) ----------------------------------------------------------------------

/** How many blocks a page of the strip reads, and how long after a failed read it tries again. */
const BLOCKS_PAGE = 24;
const BLOCKS_RETRY_MS = 30_000;

export interface RecentBlocksView {
  /** The active chain's blocks, height descending (one per height; `stale_siblings` lists the others). */
  blocks: Block[];
  loading: boolean;
  error: string | null;
  retry: () => void;
  /** Older blocks exist below the lowest one loaded. */
  hasOlder: boolean;
  loadOlder: () => void;
  /** Blocks exist above the highest one loaded (a past height's neighbourhood). */
  hasNewer: boolean;
  loadNewer: () => void;
}

const isBlock = (b: unknown): b is Block =>
  !!b && typeof b === "object" && typeof (b as Block).height === "number" && typeof (b as Block).block_hash === "string";

async function readBlocks(qs: string): Promise<{ blocks: Block[]; has_more: boolean }> {
  const res = await fetchWithRetry(`/api/blocks?${qs}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return { blocks: (Array.isArray(data?.blocks) ? data.blocks : []).filter(isBlock), has_more: !!data?.has_more };
}

/**
 * Recent blocks for a strip: the newest ones (`around` null), or the neighbourhood of a past height. New blocks from
 * the stream are added on top while the newest loaded block is the tip. A failed read is retried after a pause, when
 * the tab is shown again, or when the browser comes back online.
 */
export function useRecentBlocks({ around }: { around: number | null }): RecentBlocksView {
  const { filterByType } = useGlobalDataStream();
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(true);
  const [hasNewer, setHasNewer] = useState(around !== null);
  const [attempt, setAttempt] = useState(0);
  const busy = useRef(false);
  const blocksRef = useRef<Block[]>([]);
  useEffect(() => { blocksRef.current = blocks; }, [blocks]);

  useEffect(() => {
    let live = true;
    // a new neighbourhood (or a retry) starts loading: the read below is the external system this effect follows
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    setError(null);
    readBlocks(around === null ? `n=${BLOCKS_PAGE}` : `height=${around}&n=40`)
      .then(r => {
        if (!live) return;
        setBlocks(mergeBlocks([], r.blocks));
        setHasOlder(r.blocks.length > 0 && Math.min(...r.blocks.map(b => b.height)) > 0);
        setHasNewer(around !== null);
      })
      .catch(e => { if (live) setError(`Couldn't load blocks (${e instanceof Error ? e.message : String(e)})`); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [around, attempt]);

  // recover from a failed read without a page reload
  useEffect(() => {
    if (!error) return;
    const retry = () => { if (document.visibilityState === "visible") setAttempt(a => a + 1); };
    const timer = setTimeout(retry, BLOCKS_RETRY_MS);
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("online", retry);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", retry); window.removeEventListener("online", retry); };
  }, [error]);

  // new blocks from the stream, while the strip shows the newest blocks
  const streamBlocks = filterByType(StreamDataType.BLOCK);
  useEffect(() => {
    if (hasNewer || streamBlocks.length === 0) return;
    const incoming: Block[] = [];
    for (const m of streamBlocks) {
      const d = m.data as { hash?: string; height?: number; timestamp?: string; mining_pool?: Block["mining_pool"]; analysis?: Block["analysis"] };
      if (typeof d.hash !== "string" || typeof d.height !== "number") continue;
      incoming.push({ block_hash: d.hash, height: d.height, timestamp: d.timestamp ? new Date(d.timestamp).getTime() : Date.now(),
        mining_pool: d.mining_pool, analysis: d.analysis, isRealtime: true });
    }
    // the stream is the external system: its block events are merged in as they arrive
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBlocks(prev => {
      const top = prev.length ? prev[0].height : -1;
      return mergeBlocks(prev, incoming.filter(b => b.height >= top));
    });
  }, [streamBlocks, hasNewer]);

  // a block the stream didn't deliver (a reconnect): the templates' tip is above the newest block loaded
  const { tipHeight } = useTemplateBuffer();
  const top = blocks.length ? blocks[0].height : null;
  useEffect(() => {
    if (hasNewer || top === null || tipHeight === null || tipHeight <= top || busy.current) return;
    busy.current = true;
    readBlocks(`n=${BLOCKS_PAGE}&after=${top}`)
      .then(r => setBlocks(prev => mergeBlocks(prev, r.blocks)))
      .catch(() => { /* the next tip change tries again */ })
      .finally(() => { busy.current = false; });
  }, [tipHeight, top, hasNewer]);

  const loadOlder = useCallback(() => {
    const list = blocksRef.current;
    if (busy.current || list.length === 0 || !hasOlder) return;
    busy.current = true;
    const lowest = list[list.length - 1].height;
    readBlocks(`n=${BLOCKS_PAGE}&before=${lowest - 1}`)
      .then(r => { setBlocks(prev => mergeBlocks(prev, r.blocks)); setHasOlder(r.has_more); })
      .catch(e => setError(`Couldn't load older blocks (${e instanceof Error ? e.message : String(e)})`))
      .finally(() => { busy.current = false; });
  }, [hasOlder]);

  const loadNewer = useCallback(() => {
    const list = blocksRef.current;
    if (busy.current || list.length === 0 || !hasNewer) return;
    busy.current = true;
    readBlocks(`n=${BLOCKS_PAGE}&after=${list[0].height}`)
      .then(r => { setBlocks(prev => mergeBlocks(prev, r.blocks)); if (r.blocks.length < BLOCKS_PAGE) setHasNewer(false); })
      .catch(e => setError(`Couldn't load newer blocks (${e instanceof Error ? e.message : String(e)})`))
      .finally(() => { busy.current = false; });
  }, [hasNewer]);

  const retry = useCallback(() => setAttempt(a => a + 1), []);

  return { blocks, loading, error, retry, hasOlder, loadOlder, hasNewer, loadNewer };
}

/** Wait this long before asking again about a bucket that lacks a block or holds a pending one. */
const CREDIT_RETRY_MS = 30_000;

export interface BlockCreditsView {
  /** The credit of each height asked for that has one yet. */
  credits: ReadonlyMap<number, BlockCredit>;
  /** Over the heights asked for that have a credit: how many blocks are in each state (coverage, on hover). */
  coverage: ReturnType<typeof creditCoverage>;
  /** True while at least one requested height's credit bucket has never finished loading yet. */
  loading: boolean;
}

/**
 * Which template provider built each block (/api/block-providers; lib/blockProviders.ts), read in buckets of 16
 * heights. A bucket is read again (at most every 30 s) while it lacks one of the heights or holds a pending block.
 */
export function useBlockCredits(heights: readonly number[]): BlockCreditsView {
  const [buckets, setBuckets] = useState<ReadonlyMap<number, BucketState>>(new Map());
  const inFlight = useRef(new Set<number>());
  const [tick, setTick] = useState(0);
  const key = heights.join(",");

  useEffect(() => {
    const todo = bucketsToFetch(heights, buckets, inFlight.current, Date.now(), CREDIT_RETRY_MS);
    for (const b of todo) {
      inFlight.current.add(b);
      fetchWithRetry(`/api/block-providers?from=${b}`)
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((body: { blocks?: BlockCredit[] }) => {
          setBuckets(prev => new Map(prev).set(b, { at: Date.now(), credits: Array.isArray(body.blocks) ? body.blocks : [] }));
        })
        .catch(() => setBuckets(prev => new Map(prev).set(b, { at: Date.now(), credits: prev.get(b)?.credits ?? [] })))
        .finally(() => { inFlight.current.delete(b); });
    }
    // check again once the retry interval has passed (a new block, a pending one)
    const t = setTimeout(() => setTick(x => x + 1), CREDIT_RETRY_MS + 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, buckets, tick]);

  return useMemo(() => {
    const credits = new Map<number, BlockCredit>();
    for (const s of buckets.values()) for (const c of s.credits) credits.set(c.height, c);
    const asked = heights.map(h => credits.get(h)).filter((c): c is BlockCredit => !!c);
    const loading = heights.some(h => h >= 0 && !buckets.has(bucketOf(h)));
    return { credits, coverage: creditCoverage(asked), loading };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, key]);
}

export interface TipPoolsView {
  /** The height being mined (the newest templates'), null before any arrive. */
  height: number | null;
  /** The viewer's selected pools, each with whether its latest template is for that height. */
  pools: { pool: string; onTip: boolean }[];
  /** When the newest template from the selected pools arrived (ms), null before any. */
  latestAt: number | null;
}

/** Which pools are already building on the tip: per pool, its latest buffered template's height. */
export function useTipPools(): TipPoolsView {
  const { templates, currentHeight } = useTemplates();
  return useMemo(() => {
    const latest = new Map<string, number>();
    let latestAt: number | null = null;
    for (const t of templates) {
      const h = t.data.height;
      if ((latest.get(t.data.pool_name) ?? -1) < h) latest.set(t.data.pool_name, h);
      if (t.recvMs > 0 && (latestAt === null || t.recvMs > latestAt)) latestAt = t.recvMs;
    }
    return { height: currentHeight, pools: tipPools(latest, currentHeight), latestAt };
  }, [templates, currentHeight]);
}

// --- the live templates table (the redesign's Home, #446) ------------------------------------------------------------

export interface LiveTemplateRowsView {
  /** One row per pool the viewer selected (its latest template), plus, with Connections: All, a row for each other
   *  connection whose latest work matches no other connection's (#321). Same derived fields as today's table. */
  rows: SortedRow[];
  /** The height of the newest row shown (the one being worked on; held while paused). */
  height: number | null;
  /** True until the history prefill has finished: "no rows yet" isn't "no templates". */
  loading: boolean;
  /** True once history prefill has finished and its templates have been folded into `rows` (#362). */
  settled: boolean;
  /** When we received the first template for `height` from the selected pools (ms; latency adjusted when the
   *  viewer chose that, like the rows' times); null before any. */
  firstAtHeight: number | null;
  /** When the newest live template from the selected pools arrived (ms, independent of pause); null before any. */
  latestAt: number | null;
  /** A connection's letter (#321), for a pool's own row while another connection's row is below it. */
  letterOf: (pool: string, site?: string, replica?: string) => string | undefined;
}

/**
 * The live table's rows: the latest template per pool (and per extra connection), with the derived fields today's
 * table shows (coinbase outputs and value, ASCII tag, first transaction and its fee rate, merge mining, latency
 * adjustment). Optional `paused` freezes the rows while the stream keeps buffering underneath.
 */
export function useLiveTemplateRows({ paused = false }: { paused?: boolean } = {}): LiveTemplateRowsView {
  const { entries, currentHeight, prefill } = useTemplateBuffer();
  const { isPoolVisible } = usePoolFilter();
  const connectionRows = useConnectionRows();
  const [extraData] = useState(() => new WeakMap<ConnectionRow, StratumV1Data>());
  const latestMain = useMemo(() => latestPerPool(entries, { isPoolVisible }), [entries, isPoolVisible]);
  const latestAt = useMemo(() => {
    let best: number | null = null;
    for (const e of latestMain) if (e.recvMs > 0 && (best === null || e.recvMs > best)) best = e.recvMs;
    return best;
  }, [latestMain]);
  const input = useMemo(() => {
    const main = latestMain.map(e => e.data);
    const extra: StratumV1Data[] = [];
    for (const [pool, list] of connectionRows.byPool) {
      if (!isPoolVisible(pool)) continue;
      for (const r of list) {
        let d = extraData.get(r);
        if (!d) extraData.set(r, (d = { ...r.data, connection: r.connection }));
        extra.push(d);
      }
    }
    return extra.length ? [...main, ...extra] : main;
  }, [latestMain, isPoolVisible, connectionRows, extraData]);
  const { rows } = useTableData(input, paused, undefined, "table");
  const [latencyAdjusted] = useLatencyAdjusted("table");
  const visible = useMemo(() => rows.filter(r => isPoolVisible(r.pool_name)), [rows, isPoolVisible]);
  // the height of the rows shown, not of the buffer: while paused the rows (and so the title, rings and times) stay
  // on the height they were frozen at, even when a block arrives underneath
  const height = useMemo(() => {
    let h: number | null = null;
    for (const r of visible) if (!r.connection && (h === null || r.height > h)) h = r.height;
    return h ?? currentHeight;
  }, [visible, currentHeight]);
  const firstAtHeight = useMemo(() => {
    let first: number | null = null;
    for (const e of entries) {
      if (e.data.height !== height || !isPoolVisible(e.data.pool_name)) continue;
      const t = templateTimeMs(effectiveTimestamp(e.data, latencyAdjusted));
      if (t !== undefined && (first === null || t < first)) first = t;
    }
    return first;
  }, [entries, height, isPoolVisible, latencyAdjusted]);
  const letterOf = useCallback(
    (pool: string, site?: string, replica?: string) => connectionRows.letterOf(pool, site, replica) ?? undefined,
    [connectionRows],
  );
  const loading = prefill.status === "pending" || prefill.status === "loading";
  const settled = useMemo(() => {
    if (loading) return false;
    if (input.length === 0) return true;
    const keys = new Set(rows.map(realtimeRowKey));
    return input.every(d => keys.has(realtimeRowKey(d)));
  }, [loading, input, rows]);
  return { rows: visible, height, loading, settled, firstAtHeight, latestAt, letterOf };
}

/** Re-read the shares this often: a new block moves a share by at most one block in 2,016. */
const SHARES_REFRESH_MS = 10 * 60_000;

export interface FeedSharesView {
  shares: FeedShares | null;
  /** Each feed's share entry (null: no shares read yet). */
  byFeed: ReadonlyMap<string, FeedShare> | null;
  error: string | null;
}

/** Share of blocks per feed (/api/feed-shares; lib/feedShares.ts): the pool its templates pay, over the last 2,016 blocks. */
export function useFeedShares(): FeedSharesView {
  const [shares, setShares] = useState<FeedShares | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => fetchWithRetry("/api/feed-shares")
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b: FeedShares & { enabled?: boolean }) => {
        if (!live) return;
        if (b.enabled === false || !Array.isArray(b.feeds)) { setError("Share of blocks isn't available here"); return; }
        setShares(b);
        setError(null);
      })
      .catch(e => { if (live) setError(`Couldn't load the share of blocks (${e instanceof Error ? e.message : String(e)})`); });
    read();
    const t = setInterval(read, SHARES_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, []);
  const byFeed = useMemo(() => (shares ? new Map(shares.feeds.map(f => [f.feed, f])) : null), [shares]);
  return { shares, byFeed, error };
}

/** Re-read the providers this often: the server recomputes them every 5 minutes, and a block moves an epoch by one. */
const PROVIDERS_REFRESH_MS = 10 * 60_000;

export interface EpochProvidersView {
  /** One column per difficulty epoch (the current one so far, last), oldest first; null until read. */
  columns: GroupColumn[] | null;
  tipHeight: number | null;
  error: string | null;
}

/**
 * Block share per template provider for the last `epochs` difficulty epochs (at most 26), as on Template providers
 * (/api/template-providers; lib/templateProviders.ts). Read with the API's 26-epoch range and cut here, so a shorter
 * view needs no range of its own.
 */
export function useEpochProviders({ epochs }: { epochs: number }): EpochProvidersView {
  const [view, setView] = useState<EpochProvidersView>({ columns: null, tipHeight: null, error: null });
  useEffect(() => {
    let live = true;
    const read = () => fetchWithRetry("/api/template-providers?range=26e")
      .then(r => (r.status === 404 ? { columns: [] } : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b: { columns?: GroupColumn[]; tip_height?: number | null }) => {
        if (!live) return;
        const columns = Array.isArray(b.columns) ? b.columns.filter(c => /^[0-9][0-9,]*$/.test(c.label)).slice(-epochs) : [];
        setView({ columns, tipHeight: b.tip_height ?? null, error: columns.length ? null : "No template providers counted here yet" });
      })
      .catch(e => { if (live) setView(v => ({ ...v, error: `Couldn't load the template providers (${e instanceof Error ? e.message : String(e)})` })); });
    read();
    const t = setInterval(read, PROVIDERS_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [epochs]);
  return view;
}

export interface TemplateProvidersView {
  /** The whole answer of /api/template-providers?range=all (every counted epoch); null until read or when missing. */
  data: TemplateProviders | null;
  /** True until the initial read (or an explicit retry) finishes. */
  loading: boolean;
  /** The deployment counts no transaction sets (404), so there is nothing to show. */
  missing: boolean;
  error: string | null;
  retry: () => void;
}

/**
 * Every counted epoch's template providers, with the pools' colours (the redesign's Template providers page, #467).
 * All history is one read of about 0.2 MB, so there is no range to choose; re-read as useEpochProviders.
 */
export function useTemplateProviders(): TemplateProvidersView {
  const [state, setState] = useState<{
    attempt: number;
    data: TemplateProviders | null;
    missing: boolean;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    const read = () => fetchWithRetry("/api/template-providers?range=all")
      .then(async r => {
        if (!live) return;
        if (r.status === 404) { setState({ attempt, data: null, missing: true, error: null }); return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const b = await r.json() as TemplateProviders;
        if (live) setState({ attempt, data: b, missing: false, error: null });
      })
      .catch(e => {
        if (live) {
          setState(v => ({
            attempt,
            data: v?.attempt === attempt ? v.data : null,
            missing: false,
            error: `Couldn't load the template providers (${e instanceof Error ? e.message : String(e)})`,
          }));
        }
      });
    read();
    const t = setInterval(read, PROVIDERS_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [attempt]);

  const current = state?.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    missing: current?.missing ?? false,
    error: current?.error ?? null,
    retry,
  };
}

/** The address → pool map for labelling coinbase outputs (#344); null until loaded. */
export { usePoolAddresses, usePoolAddressesState } from "@/lib/usePoolAddresses";

// --- one block height (the redesign's Block page, #459) --------------------------------------------------------------

/** Re-read a height whose receive window is still open this often (its block's match and fork episodes can fill in). */
const DIGEST_REFRESH_MS = 60_000;

export interface HeightDigestView {
  /** The digest of the height asked for (lib/heightDigest.ts), null until read. */
  digest: HeightDigest | null;
  error: string | null;
}

/**
 * One height in numbers (/api/height-digest): per feed its first template and how long it sent only empty templates,
 * the block, its findings and match, the parents, the feeds missing, and the same numbers over the 20 heights before.
 * Re-read every minute while the height's receive window is open.
 */
export function useHeightDigest(height: number): HeightDigestView {
  const [got, setGot] = useState<{ height: number; digest: HeightDigest | null; error: string | null } | null>(null);
  const final = got?.height === height && got.digest?.final === true;
  useEffect(() => {
    let live = true;
    const read = () => fetchWithRetry(`/api/height-digest?height=${height}`)
      .then(async r => {
        const limited = rateLimitedMessage(r);
        if (limited) throw new Error(limited);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const b = (await r.json()) as HeightDigest & { enabled?: boolean };
        if (!live) return;
        if (b.enabled === false || !Array.isArray(b.feeds)) setGot({ height, digest: null, error: "This height's numbers aren't available here" });
        else setGot({ height, digest: b, error: null });
      })
      .catch(e => { if (live) setGot(g => ({ height, digest: g?.height === height ? g.digest : null, error: e instanceof Error ? e.message : String(e) })); });
    read();
    const t = final ? undefined : setInterval(read, DIGEST_REFRESH_MS);
    return () => { live = false; if (t) clearInterval(t); };
  }, [height, final]);
  return got?.height === height ? { digest: got.digest, error: got.error } : { digest: null, error: null };
}

export interface BlockMatchesView {
  /** The active-chain blocks stored at the height, each with its verified matches. */
  blocks: BlockMatches[] | null;
  /** Currently-stale blocks at the height, each with its verified matches and template-provider credit (#463). */
  staleBlocks: StaleBlockMatches[] | null;
  error: string | null;
}

/** Which stored templates carried exactly the block's transaction set (/api/block-template-matches; #235, #463). */
export function useBlockTemplateMatches(height: number): BlockMatchesView {
  const [got, setGot] = useState<{ height: number; blocks: BlockMatches[] | null; staleBlocks: StaleBlockMatches[] | null; error: string | null } | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetchWithRetry(`/api/block-template-matches?height=${height}`, { signal: ctl.signal })
      .then(async r => {
        const limited = rateLimitedMessage(r);
        if (limited) throw new Error(limited);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const b = (await r.json()) as { blocks?: BlockMatches[]; stale_blocks?: StaleBlockMatches[] };
        setGot({
          height,
          blocks: Array.isArray(b.blocks) ? b.blocks : [],
          staleBlocks: Array.isArray(b.stale_blocks) ? b.stale_blocks : [],
          error: null,
        });
      })
      .catch(e => { if (!ctl.signal.aborted) setGot({ height, blocks: null, staleBlocks: null, error: e instanceof Error ? e.message : String(e) }); });
    return () => ctl.abort();
  }, [height]);
  return got?.height === height
    ? { blocks: got.blocks, staleBlocks: got.staleBlocks, error: got.error }
    : { blocks: null, staleBlocks: null, error: null };
}

/** A block's coinbase as stored: its txid and bytes (hex, witness stripped); null where not stored yet. */
export interface StoredCoinbase { hash: string; txid: string | null; coinbase: string | null }
export interface BlockCoinbaseView {
  /** The blocks stored at the height (the active chain's, and any stale one). */
  blocks: StoredCoinbase[] | null;
  error: string | null;
}

/** The coinbase transaction of each block at a height (/api/block-coinbase; the Block page's Coinbase card, #478). */
export function useBlockCoinbase(height: number): BlockCoinbaseView {
  const [got, setGot] = useState<{ height: number; blocks: StoredCoinbase[] | null; error: string | null } | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetchWithRetry(`/api/block-coinbase?height=${height}`, { signal: ctl.signal })
      .then(async r => {
        const limited = rateLimitedMessage(r);
        if (limited) throw new Error(limited);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const b = (await r.json()) as { blocks?: StoredCoinbase[]; enabled?: boolean };
        if (b.enabled === false) throw new Error("Historical data is disabled on this deployment");
        setGot({ height, blocks: Array.isArray(b.blocks) ? b.blocks : [], error: null });
      })
      .catch(e => { if (!ctl.signal.aborted) setGot({ height, blocks: null, error: e instanceof Error ? e.message : String(e) }); });
    return () => ctl.abort();
  }, [height]);
  return got?.height === height ? { blocks: got.blocks, error: got.error } : { blocks: null, error: null };
}

export interface HeightTemplateRowsView {
  /** Every template at the height (/api/mining-notify; one stream per pool, or every connection's with Every
   *  connection on), with the same derived fields as the live table, oldest first. */
  rows: SortedRow[];
  loading: boolean;
  /** True once this height's templates have finished fetching and deriving into `rows` (#362). */
  settled: boolean;
  error: string | null;
}

/** A past height's templates, as today's height table reads them (useTableData). The Feeds filter is applied. */
export function useHeightTemplateRows(height: number): HeightTemplateRowsView {
  const { rows, isLoading, historicalSettled, loadError } = useTableData([], true, height, tableLatencySettingKey(height));
  const { isPoolVisible } = usePoolFilter();
  const visible = useMemo(() => rows.filter(r => isPoolVisible(r.pool_name)), [rows, isPoolVisible]);
  return { rows: visible, loading: isLoading, settled: historicalSettled, error: loadError };
}

// --- Forks (#462): the summary per range, a height's runs, an episode's templates -------------------------------

export type ForksRange = "6e" | "26e" | "all";

export interface ForksSummary {
  enabled: boolean;
  tip_height?: number | null;
  from_height?: number | null;
  episodes?: ForkEpisode[];
  error?: string;
}

export interface ForksSummaryView {
  /** The range's summary (/api/forks), each range read once per page view; null while it loads. */
  summary: ForksSummary | null;
  /** Every range read so far, so a jump can look for an episode in a wider one. */
  loaded: Partial<Record<ForksRange, ForksSummary>>;
  load: (r: ForksRange) => Promise<ForksSummary>;
}

/** The Forks summary (episodes, with their facts and kinds; lib/unknownParents.ts), per range. */
export function useForksSummary(range: ForksRange): ForksSummaryView {
  const [loaded, setLoaded] = useState<Partial<Record<ForksRange, ForksSummary>>>({});
  const reads = useRef(new Map<ForksRange, Promise<ForksSummary>>());
  const load = useCallback((r: ForksRange) => {
    const known = reads.current.get(r);
    if (known) return known;
    const p = fetchWithRetry(`/api/forks?range=${r}&providers=0`)
      .then(async res => {
        const limited = rateLimitedMessage(res);
        if (limited) throw new Error(limited);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ForksSummary;
      })
      .catch((e): ForksSummary => { reads.current.delete(r); return { enabled: true, error: e instanceof Error ? e.message : String(e) }; })
      .then(s => { setLoaded(m => ({ ...m, [r]: s })); return s; });
    reads.current.set(r, p);
    return p;
  }, []);
  useEffect(() => { load(range); }, [load, range]);
  return { summary: loaded[range] ?? null, loaded, load };
}

/** One height's runs (/api/forks/timeline; lib/forkLanes.ts). */
export type ForkLanesData = Omit<ForkLanes, "blocks"> & { blocks: ArrivalBlock[] };

// Each height read once per page view, at most two at a time (a list asks for its rows' heights together), FIFO so
// each batch fills from top to bottom.
const lanesReads = new Map<number, Promise<ForkLanesData | null>>();
let lanesReading = 0;
const lanesQueue: (() => void)[] = [];
function readForkLanes(height: number): Promise<ForkLanesData | null> {
  const known = lanesReads.get(height);
  if (known) return known;
  const p = new Promise<ForkLanesData | null>(resolve => {
    const run = () => {
      lanesReading++;
      fetchWithRetry(`/api/forks/timeline?height=${height}`)
        .then(r => (r.ok ? (r.json() as Promise<ForkLanesData>) : null))
        .catch(() => null)
        .then(v => { lanesReading--; lanesQueue.shift()?.(); resolve(v); });
    };
    if (lanesReading < 2) run(); else lanesQueue.push(run);
  });
  lanesReads.set(height, p);
  p.then(v => { if (!v) lanesReads.delete(height); });
  return p;
}

/**
 * The runs of each of a row's heights; null while any is loading, a height's value null when it couldn't be read. With
 * keep, the heights already read stay while new ones load in top-to-bottom order (null only before the first read).
 */
export function useForkLanes(heights: readonly number[] | null, { keep = false }: { keep?: boolean } = {}): Map<number, ForkLanesData | null> | null {
  const key = heights?.join(",") ?? "";
  const [got, setGot] = useState<{ key: string; lanes: Map<number, ForkLanesData | null> } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const list = key.split(",").map(Number);
    if (keep) {
      for (const h of list) {
        readForkLanes(h).then(l => {
          if (!live) return;
          setGot(prev => {
            if (prev?.lanes.has(h) && prev.lanes.get(h) === l) return prev;
            const next = new Map(prev?.lanes);
            next.set(h, l);
            return { key, lanes: next };
          });
        });
      }
    } else {
      Promise.all(list.map(h => readForkLanes(h).then(l => [h, l] as const)))
        .then(all => { if (live) setGot({ key, lanes: new Map(all) }); });
    }
    return () => { live = false; };
  }, [key, keep]);
  // keep: the heights read so far stay while more are read (a list that grows), so this is null only before the first
  return got && (keep || got.key === key) ? got.lanes : null;
}

// --- the redesign's Home (#478): latest changes, reported hashrate -----------------------------------------------------

/** How many change rows are kept (the slot shows about five). */
const CHANGES_KEPT = 12;
/** Results the change tracker keeps per feed: each template is fed once (by `seq`), so none is needed for re-feeds;
 * the default (500 per feed, each keyed by the whole message) grew Home's heap by megabytes in minutes (#488). */
const CHANGE_RESULTS_KEPT = 2;

/**
 * What changed in each feed's newest templates (lib/changeFeed.ts), newest first: every template entering the buffer
 * is compared with the feed's previous one (TemplateChangeTracker, in receive order; a template after a gap isn't
 * compared). Only the viewer's selected feeds are listed.
 */
export function useTemplateChanges(): ChangeEvent[] {
  const { entries } = useTemplateBuffer();
  const { isPoolVisible } = usePoolFilter();
  const ref = useRef<{ tracker: TemplateChangeTracker; seq: number } | null>(null);
  const [events, setEvents] = useState<ChangeEvent[]>([]);
  useEffect(() => {
    const state = (ref.current ??= { tracker: new TemplateChangeTracker({ maxResultsPerPool: CHANGE_RESULTS_KEPT }), seq: -1 });
    const fresh = entries.filter(e => e.seq > state.seq);
    if (!fresh.length) return;
    state.seq = Math.max(state.seq, ...fresh.map(e => e.seq));
    const byPool = new Map<string, BufferedTemplate[]>();
    for (const e of fresh) {
      const list = byPool.get(e.data.pool_name);
      if (list) list.push(e); else byPool.set(e.data.pool_name, [e]);
    }
    const add: ChangeEvent[] = [];
    for (const [pool, list] of byPool) {
      list.sort((a, b) => a.recvMs - b.recvMs);
      for (const e of list) {
        const ev = changeEvent(e.key, pool, e.recvMs, state.tracker.process(e.data, { gapBefore: !!(e.gapBefore || e.cut) }));
        if (ev) add.push(ev);
      }
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (add.length) setEvents(prev => pushEvents(prev, add, CHANGES_KEPT * 4));
  }, [entries]);
  return useMemo(() => events.filter(e => isPoolVisible(e.feed)).slice(0, CHANGES_KEPT), [events, isPoolVisible]);
}

/** Re-read the reported hashrate this often: the source is written once a day. */
const REPORTED_REFRESH_MS = 60 * 60_000;

/**
 * Hashrate as each pool reports it (/api/reported-hashrate; lib/reportedHashrate.ts), per feed, the last 7 days;
 * read only when `enabled` (the live table's option is on). A claim, never a measurement: never mix it into shares.
 */
export function useReportedHashrate(enabled: boolean): ReportedHashrate | null {
  const [data, setData] = useState<ReportedHashrate | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const read = () => fetchWithRetry("/api/reported-hashrate")
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b: Partial<ReportedHashrate>) => {
        if (live && b && typeof b.feeds === "object" && b.feeds !== null && !Array.isArray(b.feeds)) setData({ to: b.to ?? null, feeds: b.feeds });
      })
      .catch(() => { /* the column stays empty; its hover says there is no report */ });
    read();
    const t = setInterval(read, REPORTED_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [enabled]);
  return enabled ? data : null;
}

// --- fee revenue per template provider (/api/fee-revenue; lib/feeRevenue.ts) ----------------------------------------

/** How often the fee revenue is read again: the API recomputes it at most every 5 minutes. */
const FEE_REVENUE_REFRESH_MS = 5 * 60_000;
/** Cap a single fee-revenue fetch so the visual never hangs indefinitely on "Loading…". */
const FEE_REVENUE_TIMEOUT_MS = 15_000;

export interface FeeRevenueView {
  data: FeeRevenue | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Each template provider's coinbase value at each block against the median provider's, over the last `n` blocks. */
export function useFeeRevenue(n: number): FeeRevenueView {
  const [state, setState] = useState<{ n: number; attempt: number; data: FeeRevenue | null; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    const read = () => {
      activeCtl?.abort();
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), FEE_REVENUE_TIMEOUT_MS);
      fetchWithRetry(`/api/fee-revenue?n=${n}`, { signal: ctl.signal })
        .then(r => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((b: FeeRevenue | null) => {
          if (!live) return;
          setState({ n, attempt, data: b && Array.isArray(b.providers) ? b : null, error: b ? null : "No coinbase values counted yet" });
        })
        .catch(e => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading coinbase values"
            : `Couldn't load fee revenue (${e instanceof Error ? e.message : String(e)})`;
          setState(s => ({ n, attempt, data: s?.n === n ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, FEE_REVENUE_REFRESH_MS);
    return () => { live = false; activeCtl?.abort(); clearInterval(t); };
  }, [n, attempt]);
  const current = state?.n === n && state.attempt === attempt ? state : null;
  return { data: current?.data ?? null, loading: current === null, error: current?.error ?? null, retry };
}

export interface ConnectionsView {
  data: Connections | null;
  loading: boolean;
  error: string | null;
}

/** Snapshots come every 30 minutes: re-read every 10. */
const CONNECTIONS_REFRESH_MS = 10 * 60_000;

/** Each feed's TCP connection to its pool over the last `n` blocks (no addresses: owners and address groups only). */
export function useConnections(n: number): ConnectionsView {
  const [state, setState] = useState<{ n: number; data: Connections | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => fetchWithRetry(`/api/connections?n=${n}`)
      .then(r => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b: Connections | null) => {
        if (!live) return;
        setState({ n, data: b && Array.isArray(b.feeds) ? b : null, error: b ? null : "No connections recorded yet" });
      })
      .catch(e => { if (live) setState(s => ({ n, data: s?.n === n ? s.data : null, error: `Couldn't load connections (${e instanceof Error ? e.message : String(e)})` })); });
    read();
    const t = setInterval(read, CONNECTIONS_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [n]);
  const current = state?.n === n ? state : null;
  return { data: current?.data ?? null, loading: current === null, error: current?.error ?? null };
}

// --- off-mempool share per block (/api/off-mempool; lib/offMempool.ts) ----------------------------------------------

const OFF_MEMPOOL_REFRESH_MS = 5 * 60_000;
const OFF_MEMPOOL_RESYNC_RECHECK_MS = 5_000;
const OFF_MEMPOOL_TIMEOUT_MS = 20_000;

export interface OffMempoolProvider {
  name: string;
  kind: "producer" | "miner" | "other";
  pools: string[];
}

export interface OffMempoolView {
  /** Per active-chain block from fromHeight (or recordFrom if higher), oldest first (lib/offMempool.ts). */
  rows: OffRow[];
  tipHeight: number | null;
  fromHeight: number | null;
  /** The first block the mempool recorder wrote: blocks below it have no data. */
  recordFrom: number | null;
  afterGapBlocks: number;
  /** False while per-transaction Bitcoin Core default-relay-policy classification is not yet stored in the DB. */
  policySplit: boolean;
  /** False while a cold resync scan is still warming up or timed out; the client re-checks shortly. */
  resyncChecked: boolean;
  /** Template providers as the Template providers "All" pie groups them, and each row's index (null: uncounted). */
  providers: OffMempoolProvider[];
  rowProvider: (number | null)[];
  loading: boolean;
  error: string | null;
  retry: () => void;
}

interface OffMempoolPayload {
  enabled?: boolean;
  rows?: OffRow[];
  tip_height?: number | null;
  from_height?: number | null;
  record_from?: number | null;
  after_gap_blocks?: number;
  policy_split?: boolean;
  resync_checked?: boolean;
  providers?: OffMempoolProvider[];
  row_provider?: (number | null)[];
  error?: string;
}

/** Share of each block's transactions our node never had in its mempool before the block connected. */
export function useOffMempool(range: OffMempoolRange): OffMempoolView {
  const [state, setState] = useState<{
    range: OffMempoolRange;
    attempt: number;
    data: Omit<OffMempoolView, "loading" | "error" | "retry"> | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      activeCtl?.abort();
      if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null; }
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), OFF_MEMPOOL_TIMEOUT_MS);
      fetchWithRetry(`/api/off-mempool?range=${range}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          const b = (await r.json()) as OffMempoolPayload;
          if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
          return b;
        })
        .then((b) => {
          if (!live) return;
          if (b.enabled === false) {
            setState({ range, attempt, data: null, error: "Historical data is disabled on this deployment." });
            return;
          }
          const resyncChecked = b.resync_checked !== false;
          setState({
            range,
            attempt,
            data: {
              rows: Array.isArray(b.rows) ? b.rows : [],
              tipHeight: b.tip_height ?? null,
              fromHeight: b.from_height ?? null,
              recordFrom: b.record_from ?? null,
              afterGapBlocks: b.after_gap_blocks ?? 6,
              policySplit: Boolean(b.policy_split),
              resyncChecked,
              providers: Array.isArray(b.providers) ? b.providers : [],
              rowProvider: Array.isArray(b.row_provider) ? b.row_provider : [],
            },
            error: null,
          });
          if (!resyncChecked) {
            recheckTimer = setTimeout(read, OFF_MEMPOOL_RESYNC_RECHECK_MS);
          }
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading off-mempool blocks."
            : `Couldn't load off-mempool blocks (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({ range, attempt, data: s?.range === range ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, OFF_MEMPOOL_REFRESH_MS);
    return () => { live = false; activeCtl?.abort(); clearInterval(t); if (recheckTimer) clearTimeout(recheckTimer); };
  }, [range, attempt]);

  const current = state?.range === range && state.attempt === attempt ? state : null;
  const d = current?.data;
  return {
    rows: d?.rows ?? [],
    tipHeight: d?.tipHeight ?? null,
    fromHeight: d?.fromHeight ?? null,
    recordFrom: d?.recordFrom ?? null,
    afterGapBlocks: d?.afterGapBlocks ?? 6,
    policySplit: d?.policySplit ?? false,
    resyncChecked: d?.resyncChecked ?? true,
    providers: d?.providers ?? [],
    rowProvider: d?.rowProvider ?? [],
    loading: current === null,
    error: current?.error ?? null,
    retry,
  };
}

const offPositionsCache = new Map<number, [number, number][]>();

/** The off-mempool transaction positions (as runs, 1 = first after the coinbase) of one block; cached per height. */
export function useOffPositions(height: number | null): { height: number; runs: [number, number][] } | null {
  const [got, setGot] = useState<{ height: number; runs: [number, number][] } | null>(null);
  useEffect(() => {
    if (height === null || offPositionsCache.has(height)) return;
    const ctl = new AbortController();
    fetchWithRetry(`/api/off-mempool?height=${height}`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b: { runs?: [number, number][] }) => {
        const runs = Array.isArray(b.runs) ? b.runs : [];
        offPositionsCache.set(height, runs);
        setGot({ height, runs });
      })
      .catch(() => { /* optional detail on hover */ });
    return () => ctl.abort();
  }, [height]);
  if (height === null) return null;
  const cached = offPositionsCache.get(height);
  if (cached !== undefined) return { height, runs: cached };
  return got?.height === height ? got : null;
}

// --- collection coverage per feed (/api/coverage; lib/coverage.ts) --------------------------------------------------

const COVERAGE_REFRESH_MS = 5 * 60_000;
const COVERAGE_TIMEOUT_MS = 45_000;

export interface CoverageView {
  data: CoverageResponse | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Collection coverage timeline and gaps per feed over closed historical heights (/api/coverage). */
export function useCoverage(range: CoverageRange): CoverageView {
  const [state, setState] = useState<{
    range: CoverageRange;
    attempt: number;
    data: CoverageResponse | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    const read = () => {
      activeCtl?.abort();
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), COVERAGE_TIMEOUT_MS);
      fetchWithRetry(`/api/coverage?range=${range}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          if (r.status === 404) return null;
          const b = (await r.json()) as CoverageResponse & { error?: string };
          if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
          return b;
        })
        .then((b) => {
          if (!live) return;
          setState({
            range,
            attempt,
            data: b && Array.isArray(b.buckets) && Array.isArray(b.feeds) ? b : null,
            error: b ? null : "No counted heights available yet.",
          });
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading collection coverage."
            : `Couldn't load collection coverage (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({ range, attempt, data: s?.range === range ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, COVERAGE_REFRESH_MS);
    return () => {
      live = false;
      activeCtl?.abort();
      clearInterval(t);
    };
  }, [range, attempt]);

  const current = state?.range === range && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    error: current?.error ?? null,
    retry,
  };
}

// --- per-pool template-top fee rates at positions 1-15 (/api/template-top; lib/templateTop.ts) ----------------------

const TEMPLATE_TOP_REFRESH_MS = 5 * 60_000;
const TEMPLATE_TOP_RECHECK_MS = 3_000;
const TEMPLATE_TOP_TIMEOUT_MS = 20_000;

export interface TemplateTopView {
  data: TemplateTopResponse | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Per-feed fee rates at decoded template positions 1, 3, 7, and 15 compared against our node's mempool. */
export function useTemplateTop(range: TemplateTopRange): TemplateTopView {
  const [state, setState] = useState<{
    range: TemplateTopRange;
    attempt: number;
    data: TemplateTopResponse | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      activeCtl?.abort();
      if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null; }
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), TEMPLATE_TOP_TIMEOUT_MS);
      fetchWithRetry(`/api/template-top?range=${range}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          const b = (await r.json()) as Partial<Omit<TemplateTopResponse, "enabled">> & { enabled?: boolean; error?: string };
          if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
          return b;
        })
        .then((b) => {
          if (!live) return;
          if (b.enabled === false) {
            setState({ range, attempt, data: null, error: "Historical data is disabled on this deployment." });
            return;
          }
          if (!Array.isArray(b.feeds)) {
            setState({ range, attempt, data: null, error: "No decoded template positions available yet." });
            return;
          }
          const resp = b as TemplateTopResponse;
          setState({ range, attempt, data: resp, error: null });
          if (!resp.complete) {
            recheckTimer = setTimeout(read, TEMPLATE_TOP_RECHECK_MS);
          }
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading template-top positions."
            : `Couldn't load template-top positions (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({ range, attempt, data: s?.range === range ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, TEMPLATE_TOP_REFRESH_MS);
    return () => { live = false; activeCtl?.abort(); clearInterval(t); if (recheckTimer) clearTimeout(recheckTimer); };
  }, [range, attempt]);

  const current = state?.range === range && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    error: current?.error ?? null,
    retry,
  };
}

// --- per-epoch template-provider evidence (/api/template-providers/evidence; lib/providersEvidence.ts) ---------------

const EVIDENCE_TIMEOUT_MS = 20_000;
const EVIDENCE_CACHE_MAX = 64;
const evidenceCache = new Map<number, ProvidersEvidence>();

function cacheCompleteEvidence(ev: ProvidersEvidence) {
  if (!ev.complete) return;
  evidenceCache.delete(ev.epoch);
  evidenceCache.set(ev.epoch, ev);
  while (evidenceCache.size > EVIDENCE_CACHE_MAX) {
    const oldest = evidenceCache.keys().next().value;
    if (oldest !== undefined) evidenceCache.delete(oldest);
  }
}

export interface ProvidersEvidenceView {
  data: ProvidersEvidence | null;
  loading: boolean;
  /** True when the server returned 404 (no counted heights for this epoch yet, or historical data disabled). */
  missing: boolean;
  error: string | null;
  retry: () => void;
}

/**
 * Full pair-sharing evidence for one difficulty epoch (/api/template-providers/evidence).
 * Pass a difficulty epoch number, "last" (latest full epoch), "current", or null to wait.
 * Complete numeric epochs are cached in memory for the session so switching between epochs is instant.
 */
export function useProvidersEvidence(epoch: number | "last" | "current" | null): ProvidersEvidenceView {
  const key = epoch === null ? null : String(epoch);
  const cached = typeof epoch === "number" ? (evidenceCache.get(epoch) ?? null) : null;
  const [state, setState] = useState<{
    key: string;
    attempt: number;
    data: ProvidersEvidence | null;
    missing: boolean;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  // Reuse already-loaded "last" payload when the caller resolves "last" to its numeric epoch
  const reused =
    typeof epoch === "number" && state?.attempt === attempt && state.data?.epoch === epoch
      ? state.data
      : null;

  useEffect(() => {
    if (key === null || cached !== null || reused !== null) return;
    let live = true;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), EVIDENCE_TIMEOUT_MS);
    fetchWithRetry(`/api/template-providers/evidence?epoch=${encodeURIComponent(key)}`, { signal: ctl.signal })
      .then(async (r) => {
        const limited = rateLimitedMessage(r);
        if (limited) throw new Error(limited);
        if (r.status === 404) return null;
        const body = (await r.json()) as Partial<ProvidersEvidence> & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        if (!Array.isArray(body.nodes) || !Array.isArray(body.pairs) || !Array.isArray(body.providers)) {
          throw new Error("Unexpected evidence response");
        }
        return body as ProvidersEvidence;
      })
      .then((ev) => {
        if (!live) return;
        if (ev) cacheCompleteEvidence(ev);
        setState({ key, attempt, data: ev, missing: ev === null, error: null });
      })
      .catch((e) => {
        if (!live) return;
        const msg = ctl.signal.aborted
          ? "Request timed out while loading epoch evidence."
          : `Couldn't load epoch evidence (${e instanceof Error ? e.message : String(e)})`;
        setState((s) => ({
          key,
          attempt,
          data: s?.key === key ? s.data : null,
          missing: false,
          error: msg,
        }));
      })
      .finally(() => clearTimeout(timer));
    return () => {
      live = false;
      ctl.abort();
      clearTimeout(timer);
    };
  }, [key, cached, reused, attempt]);

  if (key === null) {
    return { data: null, loading: false, missing: false, error: null, retry };
  }
  if (cached !== null) {
    return { data: cached, loading: false, missing: false, error: null, retry };
  }
  if (reused !== null) {
    return { data: reused, loading: false, missing: false, error: null, retry };
  }
  const current = state?.key === key && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    missing: current?.missing ?? false,
    error: current?.error ?? null,
    retry,
  };
}

// --- rolled BIP320 version-bit classes per pool per epoch (/api/version-bits; lib/versionBits.ts) --------------------

const VERSION_BITS_REFRESH_MS = 5 * 60_000;
const VERSION_BITS_TIMEOUT_MS = 20_000;

export interface VersionBitsView {
  data: VersionBitsResponse | null;
  loading: boolean;
  /** True when the server returned 404 (no blocks stored yet, or historical data disabled). */
  missing: boolean;
  error: string | null;
  retry: () => void;
}

/** Rolled BIP320 version-bit class counts per pool per 2,016-block epoch from active-chain block headers. */
export function useVersionBits(range: VersionBitsRange = "all"): VersionBitsView {
  const [state, setState] = useState<{
    range: VersionBitsRange;
    attempt: number;
    data: VersionBitsResponse | null;
    missing: boolean;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    const read = () => {
      activeCtl?.abort();
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), VERSION_BITS_TIMEOUT_MS);
      fetchWithRetry(`/api/version-bits?range=${encodeURIComponent(range)}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          if (r.status === 404) return null;
          const body = (await r.json()) as Partial<VersionBitsResponse> & { error?: string };
          if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
          if (!Array.isArray(body.epochs)) throw new Error("Unexpected version-bits response");
          return body as VersionBitsResponse;
        })
        .then((body) => {
          if (!live) return;
          setState({
            range,
            attempt,
            data: body,
            missing: body === null,
            error: null,
          });
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading version-bit classes."
            : `Couldn't load version-bit classes (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({
            range,
            attempt,
            data: s?.range === range ? s.data : null,
            missing: false,
            error: msg,
          }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, VERSION_BITS_REFRESH_MS);
    return () => {
      live = false;
      activeCtl?.abort();
      clearInterval(t);
    };
  }, [range, attempt]);

  const current = state?.range === range && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    missing: current?.missing ?? false,
    error: current?.error ?? null,
    retry,
  };
}

// --- coinbase identity over time per feed (/api/coinbase-identity; lib/coinbaseIdentity.ts) -------------------------

const COINBASE_ID_REFRESH_MS = 5 * 60_000;
const COINBASE_ID_RECHECK_MS = 3_000;
const COINBASE_ID_TIMEOUT_MS = 20_000;
const COINBASE_ID_MAX_INCOMPLETE_POLLS = 15;

export interface CoinbaseIdentityView {
  data: CoinbaseIdentityResponse | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/**
 * Coinbase-tag identity segments per feed and connection over `[from, to)` (/api/coinbase-identity).
 * Re-polls every 3 s while cold server-side slices are warming (`complete: false`), capped at
 * `COINBASE_ID_MAX_INCOMPLETE_POLLS` retries and halting immediately on server `load_error` so a failing query never
 * spins forever.
 */
export function useCoinbaseIdentity({
  from,
  to,
  buckets,
  liveEdge = true,
}: {
  from: number;
  to: number;
  buckets: number;
  liveEdge?: boolean;
}): CoinbaseIdentityView {
  const key = `${from}:${to}:${buckets}`;
  const [state, setState] = useState<{
    key: string;
    attempt: number;
    data: CoinbaseIdentityResponse | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    let incompletePolls = 0;
    const read = () => {
      activeCtl?.abort();
      if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null; }
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), COINBASE_ID_TIMEOUT_MS);
      fetchWithRetry(`/api/coinbase-identity?from=${from}&to=${to}&buckets=${buckets}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          if (r.status === 404) return null;
          const b = (await r.json()) as Partial<CoinbaseIdentityResponse> & { error?: string };
          if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
          return b;
        })
        .then((b) => {
          if (!live) return;
          if (b === null) {
            setState({ key, attempt, data: null, error: "Coinbase identity history isn't available here yet." });
            return;
          }
          if (b.enabled === false) {
            setState({ key, attempt, data: null, error: "Historical data is disabled on this deployment." });
            return;
          }
          if (!Array.isArray(b.feeds) || !Array.isArray(b.bucket_switches)) {
            setState({ key, attempt, data: null, error: "Unexpected coinbase identity response." });
            return;
          }
          const resp = b as CoinbaseIdentityResponse;
          if (resp.load_error) {
            setState({
              key,
              attempt,
              data: resp,
              error: `Partial history loaded (${resp.hours_loaded}/${resp.hours_total} h): ${resp.load_error}`,
            });
            return;
          }
          if (!resp.complete) {
            incompletePolls += 1;
            if (incompletePolls >= COINBASE_ID_MAX_INCOMPLETE_POLLS) {
              setState({
                key,
                attempt,
                data: resp,
                error: `Timed out waiting for older history slices (${resp.hours_loaded}/${resp.hours_total} h loaded).`,
              });
              return;
            }
            setState({ key, attempt, data: resp, error: null });
            recheckTimer = setTimeout(read, COINBASE_ID_RECHECK_MS);
            return;
          }
          incompletePolls = 0;
          setState({ key, attempt, data: resp, error: null });
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading coinbase identity history."
            : `Couldn't load coinbase identity (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({ key, attempt, data: s?.key === key ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = liveEdge ? setInterval(read, COINBASE_ID_REFRESH_MS) : undefined;
    return () => {
      live = false;
      activeCtl?.abort();
      if (t) clearInterval(t);
      if (recheckTimer) clearTimeout(recheckTimer);
    };
  }, [key, from, to, buckets, liveEdge, attempt]);

  const current = state?.key === key && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    error: current?.error ?? null,
    retry,
  };
}

// --- per-connection delivery spread (/api/delivery-spread; lib/deliverySpread.ts) -----------------------------------

const DELIVERY_SPREAD_REFRESH_MS = 5 * 60_000;
const DELIVERY_SPREAD_RECHECK_MS = 3_000;
const DELIVERY_SPREAD_TIMEOUT_MS = 20_000;
const DELIVERY_SPREAD_MAX_POLLS = 15;

export interface DeliverySpreadView {
  data: DeliverySpreadResponse | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Per-pool delivery spread between direct collector connections on each height's first new-block template. */
export function useDeliverySpread(window: DeliverySpreadWindow): DeliverySpreadView {
  const [state, setState] = useState<{
    window: DeliverySpreadWindow;
    attempt: number;
    data: DeliverySpreadResponse | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    let incompletePolls = 0;

    const read = () => {
      activeCtl?.abort();
      if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null; }
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), DELIVERY_SPREAD_TIMEOUT_MS);
      fetchWithRetry(`/api/delivery-spread?n=${window}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          const b = (await r.json()) as Partial<Omit<DeliverySpreadResponse, "enabled">> & { enabled?: boolean; error?: string };
          if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
          return b;
        })
        .then((b) => {
          if (!live) return;
          if (b.enabled === false) {
            setState({ window, attempt, data: null, error: "Historical data is disabled on this deployment." });
            return;
          }
          if (!Array.isArray(b.pools)) {
            setState({ window, attempt, data: null, error: "No delivery spread data recorded yet." });
            return;
          }
          const resp = b as DeliverySpreadResponse;
          // Stop polling immediately on server-reported load_error; keep any loaded heights visible alongside the error.
          if (resp.load_error) {
            setState((s) => ({
              window,
              attempt,
              data: resp.heights_loaded > 0 ? resp : (s?.window === window ? s.data : null),
              error: resp.load_error ?? "Couldn't finish loading delivery spread.",
            }));
            return;
          }
          if (resp.complete) {
            incompletePolls = 0;
            setState({ window, attempt, data: resp, error: null });
            return;
          }
          if (incompletePolls >= DELIVERY_SPREAD_MAX_POLLS) {
            setState({
              window,
              attempt,
              data: resp.heights_loaded > 0 ? resp : null,
              error: "Older heights did not finish warming up in time; click Retry to check again.",
            });
            return;
          }
          incompletePolls++;
          setState({ window, attempt, data: resp, error: null });
          recheckTimer = setTimeout(read, DELIVERY_SPREAD_RECHECK_MS);
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading delivery spread."
            : `Couldn't load delivery spread (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({ window, attempt, data: s?.window === window ? s.data : null, error: msg }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, DELIVERY_SPREAD_REFRESH_MS);
    return () => { live = false; activeCtl?.abort(); clearInterval(t); if (recheckTimer) clearTimeout(recheckTimer); };
  }, [window, attempt]);

  const current = state?.window === window && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    error: current?.error ?? null,
    retry,
  };
}

// --- per-pool connection tip disagreement (/api/tip-disagreement; lib/tipDisagreement.ts) ----------------------------

export interface TipDisagreementView {
  data: TipDisagreement | null;
  loading: boolean;
  /** True while background chunk warmup is still running and auto-rechecking. */
  warming: boolean;
  /** True when auto-rechecking stopped after hitting the retry cap before all heights loaded. */
  warmupTimedOut: boolean;
  error: string | null;
  retry: () => void;
}

/** Re-read every 5 minutes once complete, matching the API's cache window. */
const TIP_DISAGREEMENT_REFRESH_MS = 5 * 60_000;
/** Re-check while the server is warming older chunks. */
const TIP_DISAGREEMENT_RECHECK_MS = 3_000;
/** Cap automatic warmup re-polls per window/attempt so a stalled backend never loops forever. */
const TIP_DISAGREEMENT_MAX_WARMUP_RETRIES = 15;
/** Cap a single fetch so a request never hangs indefinitely on "Loading…". */
const TIP_DISAGREEMENT_TIMEOUT_MS = 20_000;

/** Per-pool connection tip disagreements over the last `n` blocks (/api/tip-disagreement; lib/tipDisagreement.ts). */
export function useTipDisagreement(n: number): TipDisagreementView {
  const [state, setState] = useState<{
    n: number;
    attempt: number;
    data: TipDisagreement | null;
    warming: boolean;
    warmupTimedOut: boolean;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  useEffect(() => {
    let live = true;
    let activeCtl: AbortController | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    let warmupRetries = 0;

    const read = () => {
      activeCtl?.abort();
      if (recheckTimer) {
        clearTimeout(recheckTimer);
        recheckTimer = null;
      }
      const ctl = new AbortController();
      activeCtl = ctl;
      const timer = setTimeout(() => ctl.abort(), TIP_DISAGREEMENT_TIMEOUT_MS);
      fetchWithRetry(`/api/tip-disagreement?n=${n}`, { signal: ctl.signal })
        .then(async (r) => {
          const limited = rateLimitedMessage(r);
          if (limited) throw new Error(limited);
          if (r.status === 404) return null;
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return (await r.json()) as TipDisagreement;
        })
        .then((b) => {
          if (!live) return;
          if (!b || !Array.isArray(b.pools)) {
            setState({
              n,
              attempt,
              data: null,
              warming: false,
              warmupTimedOut: false,
              error: "No tip disagreement data recorded yet",
            });
            return;
          }
          const needsMore = !b.complete;
          const canRetry = needsMore && !b.load_error && warmupRetries < TIP_DISAGREEMENT_MAX_WARMUP_RETRIES;
          const timedOut = needsMore && !b.load_error && warmupRetries >= TIP_DISAGREEMENT_MAX_WARMUP_RETRIES;
          setState({
            n,
            attempt,
            data: b,
            warming: canRetry,
            warmupTimedOut: timedOut,
            error: null,
          });
          if (canRetry) {
            warmupRetries++;
            recheckTimer = setTimeout(read, TIP_DISAGREEMENT_RECHECK_MS);
          }
        })
        .catch((e) => {
          if (!live) return;
          const msg = ctl.signal.aborted
            ? "Request timed out while loading tip disagreements"
            : `Couldn't load tip disagreements (${e instanceof Error ? e.message : String(e)})`;
          setState((s) => ({
            n,
            attempt,
            data: s?.n === n ? s.data : null,
            warming: false,
            warmupTimedOut: false,
            error: msg,
          }));
        })
        .finally(() => clearTimeout(timer));
    };
    read();
    const t = setInterval(read, TIP_DISAGREEMENT_REFRESH_MS);
    return () => {
      live = false;
      activeCtl?.abort();
      clearInterval(t);
      if (recheckTimer) clearTimeout(recheckTimer);
    };
  }, [n, attempt]);
  const current = state?.n === n && state.attempt === attempt ? state : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    warming: current?.warming ?? false,
    warmupTimedOut: current?.warmupTimedOut ?? false,
    error: current?.error ?? null,
    retry,
  };
}
