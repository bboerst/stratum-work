// npm run perf: measures what the app costs the viewer's browser (#157, client performance principle).
//
// The stream sends raw templates and the browser does all processing and drawing, so CPU, memory and main-thread
// blocking are UX. This drives Chromium (CPU throttled to stand in for an ordinary laptop) against a running build,
// with every /api call answered from a deterministic synthetic fixture and the live stream replayed at a fixed rate,
// so runs are comparable across branches. See perf/README.md.

import http from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { BASE_HEIGHT, DEFAULT_PAGES, Fixture } from "./fixture";
import { addressFromScript } from "../utils/addressFromScript";
import { aggregate, parseShard, schedule, shardPages, type ShardSpec, type Side } from "./interleave";
import { markdown, type PageMetrics, type Results } from "./report";

export { DEFAULT_PAGES };
export const DEFAULT_READY_TIMEOUT_S = 30;

export interface Options {
  baseUrl: string;
  pages: string[];
  runs: number;
  /** Legacy fixed settle (s), used only as a fallback when measuring a pre-#362 build without `data-perf-signal`. */
  settleSeconds: number;
  /** Bounded timeout (s) waiting for a page's `data-perf-ready="true"` signal (#362). */
  readyTimeoutSeconds: number;
  streamSeconds: number;
  rate: number; // templates per second on the replayed stream
  cpu: number; // CPU throttling factor
  out: string;
  markdown?: string;
  compare?: string;
  label?: string;
  /** A second running build (the base) measured in the same process, alternating with --base-url run by run. */
  compareUrl?: string;
  compareLabel?: string;
  compareOut: string;
  /** Write CPU profiles of each page's load and stream phases to <dir>/<page>-{load,stream}.cpuprofile (Chrome DevTools). */
  profile?: string;
  /** Turn the realtime table's "Connections: All" setting on (#321) before each page loads. */
  connectionsAll: boolean;
  /** Optional 1-based shard slice (`--shard <i>/<n>`) to measure a subset of pages on one runner. */
  shard?: ShardSpec;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Options {
  const o: Options = {
    baseUrl: env.PERF_BASE_URL ?? "http://127.0.0.1:3000",
    pages: [...DEFAULT_PAGES],
    runs: 3,
    settleSeconds: 5,
    readyTimeoutSeconds: DEFAULT_READY_TIMEOUT_S,
    streamSeconds: 30,
    rate: 10,
    cpu: 4,
    connectionsAll: false,
    out: "perf-results.json",
    compareOut: "perf-compare.json",
  };
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    const take = () => {
      i++;
      return v;
    };
    if (k === "--base-url") o.baseUrl = take();
    else if (k === "--pages") o.pages = take().split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--runs") o.runs = Number(take());
    else if (k === "--settle") o.settleSeconds = Number(take());
    else if (k === "--ready-timeout") o.readyTimeoutSeconds = Number(take());
    else if (k === "--stream") o.streamSeconds = Number(take());
    else if (k === "--rate") o.rate = Number(take());
    else if (k === "--cpu") o.cpu = Number(take());
    else if (k === "--connections-all") o.connectionsAll = true;
    else if (k === "--out") o.out = take();
    else if (k === "--markdown") o.markdown = take();
    else if (k === "--compare") o.compare = take();
    else if (k === "--label") o.label = take();
    else if (k === "--compare-url") o.compareUrl = take();
    else if (k === "--compare-label") o.compareLabel = take();
    else if (k === "--compare-out") o.compareOut = take();
    else if (k === "--profile") o.profile = take();
    else if (k === "--shard") o.shard = parseShard(take() ?? "");
    else throw new Error(`unknown argument ${k}`);
  }
  if (o.compare && o.compareUrl) throw new Error("--compare (a results file) and --compare-url (a running build) are exclusive");
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error("--runs must be a positive integer");
  if (!Number.isFinite(o.settleSeconds) || o.settleSeconds < 0) throw new Error("--settle must be a non-negative number");
  if (!Number.isFinite(o.readyTimeoutSeconds) || o.readyTimeoutSeconds <= 0) throw new Error("--ready-timeout must be a positive number");
  return o;
}

/**
 * Seconds to shift each run's Fixture anchor earlier than `nowS`.
 *
 * `Fixture` sets `tipTimeS = Math.floor(startS) - 300`, so the 6th prefill batch lands at `Math.floor(startS) + i*0.05`
 * (spanning 1.45 s right across `startS`), and the 7th batch 50 s later. Shifting the anchor 5 s back puts all 30 pools
 * of the 6th batch strictly in the past before `/api/realtime-prefill` fires and keeps the 7th batch 45 s in the future
 * (well past `connectedAt`), so every run starts from the exact same prefill count and PRNG state (#442).
 */
export const PREFILL_ANCHOR_OFFSET_S = 5;

export function createRunFixture(nowS = Date.now() / 1000): Fixture {
  return new Fixture(undefined, nowS - PREFILL_ANCHOR_OFFSET_S);
}

/** Warm a server's SSR/route cache for `path` so neither side pays a cold first-request penalty during timed runs. */
async function warmupRoute(baseUrl: string, path: string, fetchFn: typeof fetch = fetch): Promise<void> {
  const res = await fetchFn(baseUrl + path, { cache: "no-store" });
  await res.text();
}

// ── replayed stream ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * SSE server replaying fixture templates at `rate`/s; halfway through, a new block: every pool sends new work.
 *
 * It also answers what history holds, as a database fed by the same collectors would: the fixture's templates up to
 * the moment the stream connected, plus every template the stream has sent, a second after sending it. (History that
 * never contains what the stream sent would keep every gap between the two open, and the page re-reading it.)
 *
 * With `?connections=all` (#321) it also sends another connection's work: every third pool has a second connection,
 * `b`, which follows each of its pool's templates with a template of its own (other branches), and every fourth time
 * an exact copy notice instead, about the extra messages the real stream adds. History then holds each such
 * connection's last word too, so a re-read agrees with what the stream said.
 */
export function startReplay(
  fixture: Fixture,
  rate: number,
  blockAfterS: number,
  opts: { waitForStreamStart?: boolean } = {},
) {
  const clients = new Set<http.ServerResponse>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  // One page is measured at a time: the open connection's start and what it has sent.
  let connectedAt: number | null = null;
  let streamWindowStartedAt: number | null = null;
  let sentLog: { at: number; t: ReturnType<Fixture["template"]> }[] = [];
  // Each second connection's last word: its own template (and when), or null after a copy notice.
  let connectionLog = new Map<string, { at: number; t: ReturnType<Fixture["template"]> | null }>();
  const clearState = () => {
    connectedAt = null;
    streamWindowStartedAt = null;
    sentLog = [];
    connectionLog = new Map();
  };
  const history = (nowS: number, connections: boolean) => {
    const base = fixture.prefill(Math.min(nowS, connectedAt ?? nowS));
    const sent = sentLog.filter((e) => e.at <= nowS - 1).map((e) => e.t);
    const body = { ...base, templates: [...base.templates, ...sent] };
    if (!connections) return body;
    const rows = [...connectionLog.values()].filter((e) => e.t && e.at <= nowS - 1 && nowS - e.at <= 90);
    return { ...body, connections: rows.map((e) => ({ connection: "b", age_ms: Math.round((nowS - e.at) * 1000), template: e.t })),
      letters: rows.map((e) => ({ pool_name: e.t!.pool_name, site: "s1", replica: "b", connection: "b" })) };
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(`data: ${JSON.stringify({ type: "connection", status: "connected" })}\n\n`);
    const started = Date.now() / 1000;
    connectedAt = started;
    sentLog = [];
    connectionLog = new Map();
    const connections = new URL(req.url ?? "/", "http://x").searchParams.get("connections") === "all";
    let extra = 0;
    const send = (t: ReturnType<Fixture["template"]>, poolIndex: number) => {
      const at = Date.now() / 1000;
      sentLog.push({ at, t });
      res.write(`data: ${JSON.stringify(t)}\n\n`);
      if (!connections || poolIndex % 3 !== 0) return;
      if (++extra % 4 === 0) {
        connectionLog.set(t.pool_name, { at, t: null });
        res.write(`data: ${JSON.stringify({ type: "connection_copy", pool_name: t.pool_name, connection: "b", height: t.height })}\n\n`);
      } else {
        const own = { ...t, merkle_branches: [t.merkle_branches[0].split("").reverse().join(""), ...t.merkle_branches.slice(1)],
          site: "s1", replica: "b" };
        connectionLog.set(t.pool_name, { at, t: own });
        res.write(`data: ${JSON.stringify({ type: "connection_template", connection: "b", data: own })}\n\n`);
      }
    };
    let sent = 0;
    let blockDone = false;
    const timer = setInterval(() => {
      const now = Date.now() / 1000;
      const elapsed = now - started;
      const blockDue = opts.waitForStreamStart
        ? streamWindowStartedAt !== null && now - streamWindowStartedAt >= blockAfterS
        : elapsed >= blockAfterS;
      const height = fixture.tipAt(now) + 1 + (blockDue ? 1 : 0);
      if (blockDue && !blockDone) {
        blockDone = true;
        for (let i = 0; i < fixture.opts.pools; i++) send({ ...fixture.template(i, height, now), clean_jobs: true }, i);
      }
      const due = Math.floor(elapsed * rate);
      for (; sent < due; sent++) send(fixture.template(sent % fixture.opts.pools, height, now), sent % fixture.opts.pools);
    }, 50);
    timers.add(timer);
    clients.add(res);
    req.on("close", () => {
      clearInterval(timer);
      timers.delete(timer);
      clients.delete(res);
      if (clients.size === 0) clearState();
    });
  });
  return new Promise<{
    url: string;
    close: () => void;
    startStreamWindow: (nowS?: number) => void;
    history: (nowS: number, connections: boolean) => ReturnType<typeof history>;
  }>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/stream`,
        history,
        startStreamWindow: (nowS = Date.now() / 1000) => {
          streamWindowStartedAt = nowS;
        },
        close: () => {
          for (const t of timers) clearInterval(t);
          timers.clear();
          for (const c of clients) c.end();
          clients.clear();
          clearState();
          server.close();
        },
      });
    })
  );
}

// ── one measurement ─────────────────────────────────────────────────────────────────────────────────────────────


const INIT = `
  window.__perf = { lt: [], frames: 0, ready: null, pending: [] };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perf.lt.push([e.startTime, e.duration]); })
      .observe({ type: "longtask", buffered: true });
  } catch {}
  const tick = () => { window.__perf.frames++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
`;

export type ReadyMode = "signal" | "settle-fallback";

export interface ReadyResult {
  mode: ReadyMode;
  readyMs: number;
}

/** Minimal Playwright Page surface needed by `waitForPageReady` (purely typed so unit tests can mock it cleanly). */
export interface ReadyPage {
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  evaluate<R>(pageFunction: () => R): Promise<R>;
  waitForFunction(pageFunction: () => unknown, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  waitForTimeout(timeout: number): Promise<void>;
}

/**
 * Wait for the page's initial load and pre-fill to finish drawing (#362).
 *
 * Builds that declare `header[data-topbar][data-perf-signal]` are waited on until `data-perf-ready="true"` and
 * `window.__perf.ready` are set (bounded by `readyTimeoutSeconds`, failing with pending-gate diagnostics on timeout).
 * Older pre-#362 builds without `data-perf-signal` fall back cleanly to the legacy fixed `settleSeconds` wait so
 * alternating base-vs-head comparisons during the transition PR keep running cleanly.
 */
export async function waitForPageReady(
  page: ReadyPage,
  url: string,
  { settleSeconds, readyTimeoutSeconds }: Pick<Options, "settleSeconds" | "readyTimeoutSeconds">,
): Promise<ReadyResult> {
  const topBarTimeoutMs = Math.min(readyTimeoutSeconds, 10) * 1000;
  try {
    await page.waitForSelector("header[data-topbar]", { timeout: topBarTimeoutMs });
  } catch {
    throw new Error(`${url} did not render header[data-topbar]`);
  }

  const hasSignal = await page.evaluate(() =>
    Boolean(document.querySelector("header[data-topbar][data-perf-signal]")),
  );

  if (!hasSignal) {
    await page.waitForTimeout(settleSeconds * 1000);
    const readyMs = await page.evaluate(() => performance.now());
    return { mode: "settle-fallback", readyMs };
  }

  try {
    await page.waitForFunction(
      () => {
        const p = (window as unknown as { __perf?: { ready?: number | null } }).__perf;
        return document.documentElement.dataset.perfReady === "true" && typeof p?.ready === "number";
      },
      undefined,
      { timeout: readyTimeoutSeconds * 1000 },
    );
  } catch {
    const diag = await page
      .evaluate(() => {
        const p = (window as unknown as { __perf?: { ready?: number | null; pending?: string[] } }).__perf;
        return {
          attr: document.documentElement.dataset.perfReady ?? null,
          pending: Array.isArray(p?.pending) ? p.pending : null,
          elapsedMs: Math.round(performance.now()),
        };
      })
      .catch(() => null);
    const detail = diag
      ? `data-perf-ready=${JSON.stringify(diag.attr)}, pending=[${diag.pending ? diag.pending.join(", ") : "unregistered"}], elapsed=${diag.elapsedMs}ms`
      : "page diagnostics unavailable";
    throw new Error(`${url} did not reach page-ready within ${readyTimeoutSeconds}s (${detail})`);
  }

  const readyMs = await page.evaluate(
    () => (window as unknown as { __perf: { ready: number } }).__perf.ready,
  );
  return { mode: "signal", readyMs };
}

/** Split PerformanceLongTaskTiming entries `[startTime, duration]` around the load/streaming boundary `loadEndMs`. */
export function splitLongTasks(lt: readonly [number, number][], loadEndMs: number): { loadLt: number[]; streamLt: number[] } {
  const loadLt: number[] = [];
  const streamLt: number[] = [];
  for (const [start, duration] of lt) {
    if (start < loadEndMs) loadLt.push(duration);
    else streamLt.push(duration);
  }
  return { loadLt, streamLt };
}

// /api/tx answers for any txid: in the mempool, with a fee rate derived from the txid (deterministic, synthetic)
function syntheticTxs(txids: string) {
  return txids.split(",").filter(Boolean).map((txid) => {
    const rate = 1 + (parseInt(txid.slice(0, 6), 16) % 2000) / 10;
    return { txid, found: true, status: "in_mempool", fee: Math.round(rate * 141), vsize: 141, weight: 564,
      fee_rate: rate, ancestor_fee_rate: rate, effective_fee_rate: rate, ancestor_count: 1, descendant_count: 1,
      first_seen: Date.now() - 60_000, first_seen_src: "zmq", removal: null, offmempool: null };
  });
}

// Requests to /api/tx and to mempool.space (base builds look fee rates up there), per page and side
interface FeeLookups {
  tx: number;
  mempoolSpace: number;
}

/** What one measurement runs against: a build's URL, where its CPU profiles go, and its fee-lookup counters. */
interface Target {
  baseUrl: string;
  profile?: string;
  lookups: FeeLookups;
  usedFallback: boolean;
}

async function measure(
  browser: Browser, o: Options, t: Target, path: string,
): Promise<PageMetrics> {
  // Fresh Fixture and replay server per measurement so no stream sentLog, PRNG state or wall-clock prefill step can
  // leak from one run into the next (#442). Hold the halfway block burst until the streaming window actually begins
  // so it always lands at streamSeconds / 2 regardless of how long the page took to reach ready (#362).
  const fixture = createRunFixture();
  const replay = await startReplay(fixture, o.rate, o.streamSeconds / 2, { waitForStreamStart: true });
  let ctx: Awaited<ReturnType<Browser["newContext"]>> | null = null;
  try {
    const { url: streamUrl, history } = replay;
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // The coinbase output labels' address map (#344): half the pools' payout addresses, as about half of real ones are listed
    const poolAddresses = Object.fromEntries(fixture.pools.flatMap((p, i) => {
      const a = i % 2 === 0 ? addressFromScript(Buffer.from(fixture.payoutScript(i), "hex")) : null;
      return a ? [[a, { pool: p.name }]] : [];
    }));
    const page: Page = await ctx.newPage();
    await page.addInitScript(INIT);
    if (o.connectionsAll) await page.addInitScript(() => { try { localStorage.setItem("connectionsAll", "true"); } catch {} });
    await page.route("**/api/**", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "mempool.space") t.lookups.mempoolSpace++;
      const nowS = Date.now() / 1000;
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      switch (url.pathname) {
        case "/api/runtime-config":
          // Fee rates from this deployment's /api/tx (#198), as a Postgres deployment serves them
          return json({ streamEndpoint: streamUrl, historicalDataEnabled: true, txApi: { source: "local", mempoolSpaceFallback: false } });
        case "/api/tx":
          t.lookups.tx++;
          return json({ enabled: true, supported: true, txs: syntheticTxs(url.searchParams.get("txids") ?? "") });
        case "/api/realtime-prefill":
          return json(history(nowS, url.searchParams.get("connections") === "all"));
        case "/api/blocks": {
          const around = url.searchParams.get("height");
          return json(fixture.blocks(nowS, Math.min(Number(url.searchParams.get("n") ?? 20), 50), around ? Number(around) : null));
        }
        case "/api/height-digest":
          return json(fixture.heightDigest(nowS, Number(url.searchParams.get("height") ?? BASE_HEIGHT)));
        case "/api/block-template-matches":
          return json(fixture.blockTemplateMatches(nowS, Number(url.searchParams.get("height") ?? BASE_HEIGHT)));
        case "/api/block-coinbase":
          return json(fixture.blockCoinbase(nowS, Number(url.searchParams.get("height") ?? BASE_HEIGHT)));
        case "/api/mining-notify":
          return json(fixture.miningNotify(nowS, Number(url.searchParams.get("height") ?? BASE_HEIGHT), url.searchParams.get("connections") === "all"));
        case "/api/feed-shares":
          return json(fixture.feedShares(nowS));
        case "/api/block-providers":
          return json(fixture.blockProviders(nowS, Number(url.searchParams.get("from") ?? 0)));
        case "/api/analysis-data":
          return json(url.searchParams.get("interesting") ? { items: [] } : { results: [] });
        case "/api/forks": {
          const parent = url.searchParams.get("parent");
          if (url.searchParams.get("view") === "strip") return json(fixture.forksStrip(nowS));
          return json(parent ? fixture.unknownParentDrill(nowS, parent) : fixture.unknownParents(nowS));
        }
        case "/api/forks/timeline":
          return json(fixture.forkLanes(nowS, Number(url.searchParams.get("height"))));
        case "/api/template-providers":
          return json(fixture.templateProviders(nowS, url.searchParams.get("range") ?? "all"));
        case "/api/off-mempool": {
          const height = url.searchParams.get("height");
          if (height !== null) return json({ height: Number(height), runs: [[1, 3], [14, 14]] });
          return json(fixture.offMempool(nowS, url.searchParams.get("range") ?? "1e"));
        }
        case "/api/tip-disagreement": {
          const n = Number(url.searchParams.get("n") ?? 24);
          const tip = fixture.tipAt(nowS);
          const from = Math.max(1, tip - n + 1);
          return json({
            from_height: from,
            to_height: tip,
            tip_height: tip,
            blocks: tip - from + 1,
            lag_threshold_ms: 2000,
            complete: true,
            loaded_heights: tip - from + 1,
            load_error: null,
            generated_at: Date.now(),
            pools: fixture.pools.map((p, idx) => ({
              pool: p.name,
              observed_heights: tip - from + 1,
              missing_heights: [],
              timed_conns: idx % 3 === 0 ? 2 : 1,
              vpn_conns: 0,
              affected_heights: idx === 0 ? 2 : 0,
              reversion_heights: idx === 0 ? 1 : 0,
              old_tip_heights: idx === 0 ? 1 : 0,
              stale_parent_heights: 0,
              flagged_templates: idx === 0 ? 3 : 0,
              flagged_conns: idx === 0 ? ["b"] : [],
              max_lag_ms: idx === 0 ? 4200 : null,
              median_lag_ms: idx === 0 ? 3300 : null,
              events: idx === 0 ? [
                { height: tip - 5, kind: "old_tip", kinds: ["old_tip"], conns: ["b"], timed: true, has_cross_conn: true, templates: 1, clean_jobs: 1, empty_only: false, max_lag_ms: 2400, min_lag_ms: 2400, span_ms: 0 },
                { height: tip - 1, kind: "reversion", kinds: ["reversion"], conns: ["b"], timed: true, has_cross_conn: false, templates: 2, clean_jobs: 2, empty_only: false, max_lag_ms: 4200, min_lag_ms: 3100, span_ms: 1100 },
              ] : [],
            })),
            coverage: { pools_observed: fixture.pools.length, multi_conn_pools: Math.ceil(fixture.pools.length / 3), single_conn_pools: Math.floor((fixture.pools.length * 2) / 3), vpn_only_pools: 0, pools_with_vpn: 0, heights_with_data: tip - from + 1 },
            filtered: { brief_lag_templates: 4, delayed_copy_templates: 2, resend_templates: 1, reconnect_templates: 0 },
          });
        }
        case "/api/pool-addresses":
          return json(poolAddresses);
        case "/api/stream":
          return route.abort();
        default:
          return json([]);
      }
    });
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Performance.enable");
    if (o.cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: o.cpu });
    const metrics = async () =>
      Object.fromEntries(((await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] }).metrics.map((m) => [m.name, m.value]));
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return (await metrics()).JSHeapUsedSize / 1e6;
    };

    if (t.profile) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
      await cdp.send("Profiler.start");
    }
    await page.goto(t.baseUrl + path, { waitUntil: "load" });
    const ready = await waitForPageReady(page, t.baseUrl + path, o);
    if (ready.mode === "settle-fallback") t.usedFallback = true;
    if (t.profile) {
      const { profile } = (await cdp.send("Profiler.stop")) as { profile: unknown };
      mkdirSync(t.profile, { recursive: true });
      writeFileSync(`${t.profile}/${path.replace(/[^a-z0-9]+/gi, "_") || "root"}-load.cpuprofile`, JSON.stringify(profile));
      await cdp.send("Profiler.start");
    }
    const m1 = await metrics();
    const loadEndMs = await page.evaluate(() => performance.now());
    const heap1 = await heap();
    const frames0 = await page.evaluate(() => (window as unknown as { __perf: { frames: number } }).__perf.frames);
    replay.startStreamWindow();
    await page.waitForTimeout(o.streamSeconds * 1000);
    const frames1 = await page.evaluate(() => (window as unknown as { __perf: { frames: number } }).__perf.frames);
    if (t.profile) {
      const { profile } = (await cdp.send("Profiler.stop")) as { profile: unknown };
      writeFileSync(`${t.profile}/${path.replace(/[^a-z0-9]+/gi, "_") || "root"}-stream.cpuprofile`, JSON.stringify(profile));
    }
    const heap2 = await heap();
    const m2 = await metrics();
    const lt = await page.evaluate(() => (window as unknown as { __perf: { lt: [number, number][] } }).__perf.lt);

    const { loadLt, streamLt } = splitLongTasks(lt, loadEndMs);
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    return {
      loadScriptS: m1.ScriptDuration,
      loadLongestTaskMs: loadLt.length ? Math.max(...loadLt) : 0,
      loadLongTasksMs: sum(loadLt),
      streamCpuPct: ((m2.TaskDuration - m1.TaskDuration) / o.streamSeconds) * 100,
      streamLongTasks: streamLt.length,
      streamLongestTaskMs: streamLt.length ? Math.max(...streamLt) : 0,
      fps: (frames1 - frames0) / o.streamSeconds,
      heapMB: heap2,
      heapGrowthMB: heap2 - heap1,
      domNodes: m2.Nodes,
      readyMs: ready.readyMs,
    };
  } finally {
    await ctx?.close();
    replay.close();
  }
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const allPages = o.pages;
  const targetPages = o.shard ? shardPages(allPages, o.shard) : allPages;
  const sides: Side[] = o.compareUrl ? ["compare", "primary"] : ["primary"];
  // With two builds, profiles go to <dir>/primary and <dir>/compare so the sides don't overwrite each other
  const profileDir = (side: Side) => (o.profile && o.compareUrl ? `${o.profile}/${side}` : o.profile);
  const targets = {} as Record<Side, Target>;
  for (const side of sides) {
    const baseUrl = side === "primary" ? o.baseUrl : o.compareUrl!;
    targets[side] = { baseUrl, profile: profileDir(side), lookups: { tx: 0, mempoolSpace: 0 }, usedFallback: false };
  }
  const pages = { primary: {}, compare: {} } as Record<Side, Record<string, PageMetrics>>;
  if (targetPages.length === 0) {
    console.error(o.shard ? `shard ${o.shard.index}/${o.shard.total}: no pages assigned` : "no pages to measure");
  } else {
    const browser = await chromium.launch();
    try {
      const steps = schedule(targetPages, o.runs, Boolean(o.compareUrl));
      for (const path of targetPages) {
        const runs = { primary: [], compare: [] } as Record<Side, PageMetrics[]>;
        for (const side of sides) {
          targets[side].lookups = { tx: 0, mempoolSpace: 0 };
          await warmupRoute(targets[side].baseUrl, path);
        }
        for (const step of steps.filter((s) => s.path === path)) {
          runs[step.side].push(await measure(browser, o, targets[step.side], path));
        }
        const readySummary: string[] = [];
        for (const side of sides) {
          const { tx, mempoolSpace } = targets[side].lookups;
          const sideLabel = side === "primary" ? o.label ?? "primary" : o.compareLabel ?? "compare";
          // Fee-rate lookups the page made (not a metric: base and branch builds may use different sources)
          if (tx || mempoolSpace) {
            const who = o.compareUrl ? ` (${sideLabel})` : "";
            console.error(`${path}${who}: fee-rate requests per run: /api/tx ${tx / o.runs}, mempool.space ${mempoolSpace / o.runs}`);
          }
          pages[side][path] = aggregate(runs[side]);
          const readyMs = pages[side][path].readyMs;
          if (readyMs !== undefined) {
            const tag = targets[side].usedFallback ? "settle-fallback" : "ready";
            readySummary.push(o.compareUrl ? `${sideLabel} ${tag} ${(readyMs / 1000).toFixed(2)}s` : `${tag} ${(readyMs / 1000).toFixed(2)}s`);
          }
        }
        console.error(`measured ${path}${readySummary.length ? ` (${readySummary.join("; ")})` : ""}`);
      }
    } finally {
      await browser.close();
    }
  }
  const { out, markdown: md, compare, compareUrl, compareLabel, compareOut, shard, ...options } = o;
  const shardMeta = shard ? { shard, allPages } : {};
  const results: Results = {
    label: o.label,
    options: {
      ...options,
      pages: targetPages,
      ...shardMeta,
      ...(compareUrl ? { interleaved: true } : {}),
      ...(targets.primary.usedFallback ? { readyFallback: true } : {}),
    },
    pages: pages.primary,
  };
  writeFileSync(out, JSON.stringify(results, null, 2));
  let base: Results | undefined;
  if (compareUrl) {
    // The compare side's own results, in the same format as a separate run, so it can be fed to --compare later
    base = {
      label: compareLabel,
      options: {
        ...options,
        pages: targetPages,
        ...shardMeta,
        interleaved: true,
        baseUrl: compareUrl,
        ...(targets.compare.usedFallback ? { readyFallback: true } : {}),
      },
      pages: pages.compare,
    };
    writeFileSync(compareOut, JSON.stringify(base, null, 2));
  } else if (compare) {
    base = JSON.parse(readFileSync(compare, "utf8")) as Results;
  }
  const text = markdown(results, base);
  if (md) writeFileSync(md, text + "\n");
  console.log(text);
}

if (process.argv[1] && /run\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
