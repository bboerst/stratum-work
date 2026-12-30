import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import {
  CHUNK_TIMEOUT_MS,
  getActiveTipHeight,
  readTipDisagreementChunk,
} from "../../../lib/db/tip-disagreement";
import {
  CHUNK_HEIGHTS,
  chunkHeightsNewestFirst,
  deriveTipDisagreement,
  WINDOWS,
  type CandidateDisagreementRow,
  type HeightCoverageRow,
  type TipDisagreement,
  type TipDisagreementWindow,
} from "../../../lib/tipDisagreement";

export const dynamic = "force-dynamic";

/**
 * Per-pool connection tip disagreement, for the /v/tip-disagreement visual (lib/tipDisagreement.ts;
 * docs/methodology.md, "Tip disagreement"):
 *
 *   GET /api/tip-disagreement[?n=24|72|144]
 *
 * Caching & database protection:
 * - Closed heights (`final: true`, whose own and predecessor receive windows have closed) are cached immutably per
 *   height (capped at MAX_CACHED_HEIGHTS = 256); open heights near the tip refresh after OPEN_HEIGHT_TTL_MS (60 s).
 * - ONE shared single-flight warmup chain (`inflight`) serializes all <= 23-height chunk queries across all windows
 *   (24 / 72 / 144) and concurrent HTTP requests so at most one database connection is used at any instant.
 * - Cold requests wait up to COLD_WAIT_MS (4.5 s) before returning whatever heights are loaded so far
 *   (`complete: false`, `Cache-Control: no-store`), while the shared chain continues warming older chunks.
 * - Chunk failures trigger a 15 s cooldown (`ERROR_COOLDOWN_MS`) with a fixed sanitized `load_error` message,
 *   preventing repeated failing scans under database pressure.
 * - Complete summaries use single-flight stale-while-revalidate (SUMMARY_MS = 5 min).
 */
const SUMMARY_MS = 5 * 60_000;
const COLD_WAIT_MS = 4_500;
const OPEN_HEIGHT_TTL_MS = 60_000;
const ERROR_COOLDOWN_MS = 15_000;
const MAX_CACHED_HEIGHTS = 256;
const LOAD_ERROR_MESSAGE = "Database read failed while loading older blocks; click Retry to try again.";

type Body = TipDisagreement & { generated_at: number };

interface SwrEntry<T> {
  at: number;
  promise: Promise<T | null>;
  settled: T | null;
}

interface HeightTipCacheEntry {
  final: boolean;
  loadedAt: number;
  coverage: HeightCoverageRow[];
  events: CandidateDisagreementRow[];
}

interface Store {
  summaries: Map<TipDisagreementWindow, SwrEntry<Body>>;
  heights: Map<number, HeightTipCacheEntry>;
  inflight: Promise<void> | null;
  lastBatchError: { at: number; message: string } | null;
}

const g = globalThis as unknown as { __tipDisagreement?: Store };
function store(): Store {
  return (g.__tipDisagreement ??= {
    summaries: new Map(),
    heights: new Map(),
    inflight: null,
    lastBatchError: null,
  });
}

function pruneHeightCache(cache: Map<number, HeightTipCacheEntry>) {
  if (cache.size <= MAX_CACHED_HEIGHTS) return;
  const sorted = [...cache.keys()].sort((a, b) => a - b);
  const drop = cache.size - MAX_CACHED_HEIGHTS;
  for (let i = 0; i < drop; i++) cache.delete(sorted[i]);
}

function isHeightFresh(entry: HeightTipCacheEntry | undefined, now: number): boolean {
  if (!entry) return false;
  if (entry.final) return true;
  return now - entry.loadedAt <= OPEN_HEIGHT_TTL_MS;
}

function swr(
  key: TipDisagreementWindow,
  read: () => Promise<Body | null>,
): Promise<Body | null> {
  const map = store().summaries;
  const now = Date.now();
  const current = map.get(key);
  if (current && now - current.at <= SUMMARY_MS) {
    return current.settled !== null ? Promise.resolve(current.settled) : current.promise;
  }
  const previous = current?.settled ?? null;
  const promise = Promise.resolve().then(read);
  const entry: SwrEntry<Body> = { at: now, settled: previous, promise };
  map.set(key, entry);
  promise.then(
    (value) => {
      if (map.get(key) !== entry) return;
      if (value !== null && value.complete && value.load_error === null) {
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

async function ensureHeightsLoaded(from: number, to: number, tip: number): Promise<void> {
  const st = store();
  const staleHeights = () => {
    const now = Date.now();
    const out: number[] = [];
    for (let h = from; h <= to; h++) {
      if (!isHeightFresh(st.heights.get(h), now)) out.push(h);
    }
    return out;
  };
  if (staleHeights().length === 0) return;

  // Enforce failure cooldown before scheduling new chunk scans.
  if (st.lastBatchError && Date.now() - st.lastBatchError.at < ERROR_COOLDOWN_MS) {
    return;
  }

  // Chain onto the single shared inflight promise so window switches (24/72/144) never run concurrent heavy scans.
  const prev = st.inflight ?? Promise.resolve();
  const work = prev.then(async () => {
    if (st.lastBatchError && Date.now() - st.lastBatchError.at < ERROR_COOLDOWN_MS) return;
    const todo = staleHeights();
    if (todo.length === 0) return;
    const chunks = chunkHeightsNewestFirst(todo, CHUNK_HEIGHTS);
    for (const chunk of chunks) {
      const stillMissing: number[] = [];
      const now = Date.now();
      for (let h = chunk.from; h <= chunk.to; h++) {
        if (!isHeightFresh(st.heights.get(h), now)) stillMissing.push(h);
      }
      if (stillMissing.length === 0) continue;
      const cFrom = stillMissing[0];
      const cTo = stillMissing[stillMissing.length - 1];
      try {
        const res = await readTipDisagreementChunk(cFrom, cTo, tip, CHUNK_TIMEOUT_MS);
        const covByH = new Map<number, HeightCoverageRow[]>();
        const evByH = new Map<number, CandidateDisagreementRow[]>();
        for (const c of res.coverage) {
          let list = covByH.get(c.height);
          if (!list) covByH.set(c.height, (list = []));
          list.push(c);
        }
        for (const e of res.events) {
          let list = evByH.get(e.height);
          if (!list) evByH.set(e.height, (list = []));
          list.push(e);
        }
        const loadedAt = Date.now();
        for (let h = cFrom; h <= cTo; h++) {
          const isFinal =
            Boolean(res.finalByHeight.get(h)) && Boolean(res.finalByHeight.get(Math.max(0, h - 1)));
          st.heights.set(h, {
            final: isFinal,
            loadedAt,
            coverage: covByH.get(h) ?? [],
            events: evByH.get(h) ?? [],
          });
        }
        st.lastBatchError = null;
        pruneHeightCache(st.heights);
      } catch (err) {
        if (["42P01", "42883"].includes((err as { code?: string })?.code ?? "")) {
          throw err;
        }
        console.error(`Tip-disagreement chunk ${cFrom}-${cTo} failed:`, err);
        st.lastBatchError = { at: Date.now(), message: LOAD_ERROR_MESSAGE };
        break;
      }
    }
  });

  const tracked = work.finally(() => {
    if (st.inflight === tracked) st.inflight = null;
  });
  st.inflight = tracked;

  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    tracked,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, COLD_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

async function buildSummary(n: TipDisagreementWindow): Promise<Body | null> {
  const tip = await getActiveTipHeight();
  if (tip === null) return null;

  const to = tip;
  const from = Math.max(1, to - n + 1);
  await ensureHeightsLoaded(from, to, tip);

  const st = store();
  const coverage: HeightCoverageRow[] = [];
  const events: CandidateDisagreementRow[] = [];
  let loadedHeights = 0;
  for (let h = from; h <= to; h++) {
    const entry = st.heights.get(h);
    if (!entry) continue;
    loadedHeights++;
    coverage.push(...entry.coverage);
    events.push(...entry.events);
  }
  const totalBlocks = Math.max(0, to - from + 1);
  const complete = loadedHeights >= totalBlocks;
  const activeError =
    !complete && st.lastBatchError && Date.now() - st.lastBatchError.at < ERROR_COOLDOWN_MS
      ? st.lastBatchError.message
      : null;

  return {
    ...deriveTipDisagreement({
      from_height: from,
      to_height: to,
      tip_height: tip,
      coverage,
      events,
      complete,
      loaded_heights: loadedHeights,
      load_error: activeError,
    }),
    generated_at: Date.now(),
  };
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const nParam = new URL(request.url).searchParams.get("n");
  const n = nParam === null ? WINDOWS[0] : Number(nParam);
  if (
    (nParam !== null && !/^\d+$/.test(nParam)) ||
    !Number.isInteger(n) ||
    !(WINDOWS as readonly number[]).includes(n)
  ) {
    return NextResponse.json({ error: `n must be one of ${WINDOWS.join(", ")}` }, { status: 400 });
  }
  try {
    const body = await swr(n as TipDisagreementWindow, () => buildSummary(n as TipDisagreementWindow));
    if (!body) return NextResponse.json({ error: "no blocks recorded yet" }, { status: 404 });
    return NextResponse.json(body, {
      headers: { "Cache-Control": body.complete ? "public, max-age=60" : "no-store" },
    });
  } catch (error: unknown) {
    // Missing table or function (e.g. web deployed against an unmigrated database): treat as empty, never 500.
    if (["42P01", "42883"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "no templates recorded yet" }, { status: 404 });
    }
    console.error("Error reading tip disagreement:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
