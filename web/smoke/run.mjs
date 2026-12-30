#!/usr/bin/env node
// Smoke test: use the site as a visitor would, against a running build (web/smoke/README.md).
//
//   node web/smoke/run.mjs --base-url http://127.0.0.1:3000 [--concurrency 2] [--time-limit 600] [--settle 3]
//                          [--allow-external] [--no-mobile-overflow] [--out smoke.json]
//
// Every page route (web/app/**/page.tsx) is opened in Chromium; dynamic segments are filled from the site's own API (a
// height, a fork episode, a pool) or from in-app links found on other pages. Every route handler (web/app/**/route.ts:
// the API, /llms, link-preview images) is called with GET and sample parameters. Read-only: GET requests only, at most
// `--concurrency` at a time, within `--time-limit` seconds, so it can also run against a deployed site.
//
// Fails on: a page or API status >= 500 (pages: >= 400, except a 404 for a sample the site had no data for), a JSON
// response that doesn't parse, an uncaught page error, a console error (CONSOLE_ALLOW below, each with a reason), a
// React hydration error, a same-origin request from a page that fails or returns >= 500, mobile (360px) horizontal
// overflow or clipped table headers (MOBILE_OVERFLOW_ALLOW in mobileOverflow.mjs), an in-app link (a[href^="/"])
// that returns >= 400 or doesn't settle within 5 redirects, /api/stream sending nothing, and a dynamic route with no
// sample value (add one to PAGE_SAMPLES / API_SAMPLES). Requests to other origins are blocked (deterministic, nothing
// leaves the machine) unless --allow-external.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import {
  MOBILE_OVERFLOW_ALLOW,
  MOBILE_OVERFLOW_TOLERANCE_PX,
  MOBILE_VIEWPORT,
  collectMobileOverflow,
  evaluateMobileOverflow,
  isMobileOverflowAllowed,
} from "./mobileOverflow.mjs";

export {
  MOBILE_OVERFLOW_ALLOW,
  MOBILE_OVERFLOW_TOLERANCE_PX,
  MOBILE_VIEWPORT,
  collectMobileOverflow,
  evaluateMobileOverflow,
  isMobileOverflowAllowed,
};

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Console errors that are not failures. Each needs a reason; keep this list short.
const CONSOLE_ALLOW = [
  // { match: /regex/, reason: "why this is expected" },
];
// Same-origin requests a page makes that may answer 4xx. `noData`: only on a site with no blocks (an empty database).
const RESPONSE_ALLOW = [
  { match: /^\/api\/template-providers(\?|$)/, status: 404, noData: true,
    reason: "no difficulty epoch is counted yet; the Template providers page shows its empty state" },
  { match: /^\/api\/template-providers\/evidence(\?|$)/, status: 404, noData: true,
    reason: "no difficulty epoch is counted yet; the Threshold visual shows its empty state" },
  { match: /^\/api\/fee-revenue(\?|$)/, status: 404, noData: true,
    reason: "no coinbase value is counted yet; the Fee revenue visual shows its empty state" },
  { match: /^\/api\/connections(\?|$)/, status: 404, noData: true,
    reason: "no connection is recorded yet; the Connections visual shows its empty state" },
  { match: /^\/api\/coverage(\?|$)/, status: 404, noData: true,
    reason: "no transaction sets are counted yet; the Collection coverage visual shows its empty state" },
  { match: /^\/api\/version-bits(\?|$)/, status: 404, noData: true,
    reason: "no active-chain blocks are stored yet; the Version-bit classes visual shows its empty state" },
  { match: /^\/api\/tip-disagreement(\?|$)/, status: 404, noData: true,
    reason: "no blocks are recorded yet; the Tip disagreement visual shows its empty state" },
];

// --- options -------------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const o = { baseUrl: null, appDir: path.join(HERE, "..", "app"), concurrency: 2, timeLimit: 600, settle: 3,
    allowExternal: false, mobileOverflow: true, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--base-url") o.baseUrl = v();
    else if (a === "--app-dir") o.appDir = v();
    else if (a === "--concurrency") o.concurrency = Number(v());
    else if (a === "--time-limit") o.timeLimit = Number(v());
    else if (a === "--settle") o.settle = Number(v());
    else if (a === "--allow-external") o.allowExternal = true;
    else if (a === "--no-mobile-overflow") o.mobileOverflow = false;
    else if (a === "--out") o.out = v();
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.help && !o.baseUrl) throw new Error("--base-url is required");
  if (!(o.concurrency >= 1) || !(o.timeLimit > 0) || !(o.settle >= 0)) throw new Error("bad --concurrency, --time-limit or --settle");
  return o;
}

// --- routes from the app directory -----------------------------------------------------------------------------------
/** Page and route-handler paths under app/, as Next.js serves them: route groups dropped, private folders skipped. */
export function appRoutes(appDir) {
  const pages = [], handlers = [];
  const walk = (dir, segs) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name.startsWith("_") || e.name.startsWith("@")) continue;
        walk(path.join(dir, e.name), /^\(.*\)$/.test(e.name) ? segs : [...segs, e.name]);
      } else if (/^page\.(tsx|ts|jsx|js)$/.test(e.name)) {
        pages.push("/" + segs.join("/"));
      } else if (/^route\.(ts|js)$/.test(e.name)) {
        handlers.push("/" + segs.join("/"));
      }
    }
  };
  walk(appDir, []);
  return { pages: pages.sort(), handlers: handlers.sort() };
}

const isDynamic = (route) => route.includes("[");
/** A regex matching concrete paths of a route pattern. */
export function routeRegex(route) {
  const body = route.split("/").map((s) => {
    if (/^\[\[\.\.\..+\]\]$/.test(s)) return "(?:/.*)?";
    if (/^\[\.\.\..+\]$/.test(s)) return "/.+";
    if (/^\[.+\]$/.test(s)) return "/[^/]+";
    return s ? "/" + s.replace(/[.*+?^${}()|\\]/g, "\\$&") : "";
  }).join("");
  return new RegExp(`^${body || "/"}$`);
}

// --- samples ---------------------------------------------------------------------------------------------------------
// Values for dynamic segments, from the site's own API (read-only). With no data, each falls back to a value that may be
// a 404 (accepted then: the page has nothing to show, which is not a failure).
const FALLBACK_HEIGHT = 900000;
const KIND_SLUG = { stale: "race", bitcoin_block: "unrecorded", never_appeared: "never-appeared", other_chain: "other-chain",
  invalid_parent: "invalid-parent", invalid_coinbase: "invalid-coinbase", undetermined: "undetermined" };

async function discover(get) {
  const c = { tip: null, hash: null, pool: null, fork: null };
  const blocks = await get("/api/blocks?n=1");
  const b = blocks?.blocks?.[0];
  if (b) { c.tip = b.height; c.hash = b.block_hash; c.pool = b.mining_pool?.name ?? null; }
  if (!c.pool) {
    const pools = await get("/api/pools");
    if (Array.isArray(pools) && pools[0]?.name) c.pool = pools[0].name;
  }
  const forks = await get("/api/forks?range=all");
  const e = forks?.episodes?.find((x) => KIND_SLUG[x.kind]) ?? null;
  if (e) c.fork = { height: e.height, kind: KIND_SLUG[e.kind], parent: e.parent };
  return c;
}

// Page routes: path(s) for a context. `data: false` = a fallback value; a 404 is accepted for it.
const s = (p, data) => [{ path: p, data }];
const PAGE_SAMPLES = {
  "/height/[height]": (c) => s(`/height/${c.tip ?? FALLBACK_HEIGHT}`, c.tip !== null),
  "/providers/[height]": (c) => s(`/providers/${c.tip ?? FALLBACK_HEIGHT}`, c.tip !== null),
  "/forks/[height]": (c) => s(`/forks/${c.fork?.height ?? FALLBACK_HEIGHT}`, !!c.fork),
  "/forks/[height]/[kind]": (c) => s(c.fork ? `/forks/${c.fork.height}/${c.fork.kind}` : `/forks/${FALLBACK_HEIGHT}/race`, !!c.fork),
  "/template/[poolName]": (c) => s(`/template/${encodeURIComponent(c.pool ?? "Unknown")}`, true),
  // /v/[id]: visuals linked from /v are crawled too, and newer visuals are sampled explicitly so they aren't cut off
  // by the 5-link dynamic cap.
  "/v/[id]": () => [
    { path: "/v/cooperate", data: true },
    { path: "/v/threshold", data: true },
    { path: "/v/version-bits", data: true },
    { path: "/v/coinbase-identity", data: true },
    { path: "/v/delivery-spread", data: true },
    { path: "/v/tip-disagreement", data: true },
  ],
};

const ZERO_TXID = "0".repeat(64);
// Route handlers: the URLs to GET. A static route without an entry is called bare; a dynamic one needs an entry.
const API_SAMPLES = {
  "/api/analysis-data": (c) => ["", `?height=${c.tip ?? FALLBACK_HEIGHT}`, "?interesting=true"],
  "/api/block-coinbase": (c) => [`?height=${c.tip ?? FALLBACK_HEIGHT}`],
  "/api/block-pool-first-seen": (c) => [`?height=${c.tip ?? FALLBACK_HEIGHT}`],
  "/api/block-providers": (c) => ["", `?from=${Math.floor(((c.tip ?? FALLBACK_HEIGHT) - 15) / 16) * 16}`],
  "/api/block-template-matches": (c) => [`?height=${c.tip ?? FALLBACK_HEIGHT}`],
  "/api/blocks": (c) => ["", "?n=5", `?before=${c.tip ?? FALLBACK_HEIGHT}`, `?height=${c.tip ?? FALLBACK_HEIGHT}`,
    `?after=${(c.tip ?? FALLBACK_HEIGHT) - 3}`],
  "/api/forks": (c) => ["", "?range=6e", "?range=26e", "?range=all", "?range=6e&providers=0", "?view=strip", "?view=providers",
    ...(c.fork ? [`?parent=${c.fork.parent}`] : [])],
  "/api/connections": () => ["", "?n=144", "?n=1008"],
  "/api/coinbase-identity": () => ["", "?buckets=24"],
  "/api/coverage": () => ["", "?range=144", "?range=2016", "?range=all"],
  "/api/delivery-spread": () => ["", "?n=24", "?n=72", "?n=144"],
  "/api/fee-revenue": () => ["", "?n=144", "?n=2016"],
  "/api/forks/timeline": (c) => [`?height=${c.fork?.height ?? c.tip ?? FALLBACK_HEIGHT}`],
  "/api/height-digest": (c) => [`?height=${c.tip ?? FALLBACK_HEIGHT}`],
  "/api/mining-notify": (c) => [`?height=${c.tip ?? FALLBACK_HEIGHT}`, `?height=${c.tip ?? FALLBACK_HEIGHT}&connections=all`],
  "/api/realtime-prefill": () => ["", "?connections=all"],
  "/api/stale-blocks": () => ["", "?n=5"],
  "/api/stream": () => ["", "?connections=all"],
  "/api/template-providers": () => ["", "?range=6e", "?range=26e", "?range=all"],
  "/api/template-providers/evidence": () => ["", "?epoch=current", "?epoch=last"],
  "/api/template-top": () => ["", "?range=36", "?range=144", "?range=504"],
  "/api/tip-disagreement": () => ["", "?n=24", "?n=72", "?n=144"],
  "/api/tx": () => [`?txids=${ZERO_TXID}`],
  "/api/tx/[txid]": () => [`/api/tx/${ZERO_TXID}`],
  "/api/version-bits": () => ["", "?range=6e", "?range=26e", "?range=all"],
  "/llms/forks/[...path]": (c) => [`/llms/forks/${c.fork ? `${c.fork.height}/${c.fork.kind}` : FALLBACK_HEIGHT}`],
  "/llms/guide/[section]": () => ["/llms/guide/all"],
  "/llms/height/[height]": (c) => [`/llms/height/${c.tip ?? FALLBACK_HEIGHT}`],
  "/forks/[height]/opengraph-image": (c) => [`/forks/${c.fork?.height ?? FALLBACK_HEIGHT}/opengraph-image`],
  "/forks/[height]/twitter-image": (c) => [`/forks/${c.fork?.height ?? FALLBACK_HEIGHT}/twitter-image`],
  "/forks/[height]/[kind]/opengraph-image": (c) => [c.fork ? `/forks/${c.fork.height}/${c.fork.kind}/opengraph-image` : `/forks/${FALLBACK_HEIGHT}/race/opengraph-image`],
  "/forks/[height]/[kind]/twitter-image": (c) => [c.fork ? `/forks/${c.fork.height}/${c.fork.kind}/twitter-image` : `/forks/${FALLBACK_HEIGHT}/race/twitter-image`],
  "/providers/[height]/opengraph-image": (c) => [`/providers/${c.tip ?? FALLBACK_HEIGHT}/opengraph-image`],
  "/providers/[height]/twitter-image": (c) => [`/providers/${c.tip ?? FALLBACK_HEIGHT}/twitter-image`],
};

/** The URLs to GET for a route handler: entries starting with "?" are query strings on the route itself. */
export function handlerUrls(route, ctx) {
  const entry = API_SAMPLES[route];
  if (!entry) return isDynamic(route) ? null : [route];
  return entry(ctx).map((u) => (u === "" ? route : u.startsWith("?") ? route + u : u));
}

// --- helpers ---------------------------------------------------------------------------------------------------------
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

const isHydration = (text) => /hydrat/i.test(text) || /Minified React error #(418|419|422|423|425)\b/.test(text);

// --- main ------------------------------------------------------------------------------------------------------------
async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\nusage: node web/smoke/run.mjs --base-url <url> [--concurrency 2] [--time-limit 600] [--settle 3] [--allow-external] [--no-mobile-overflow] [--out file]`);
    process.exit(2);
  }
  if (opts.help) {
    console.log("usage: node web/smoke/run.mjs --base-url <url> [--concurrency 2] [--time-limit 600] [--settle 3] [--allow-external] [--no-mobile-overflow] [--out file]");
    return;
  }
  const base = new URL(opts.baseUrl);
  const origin = base.origin;
  const deadline = Date.now() + opts.timeLimit * 1000;
  const failures = [];
  const results = { pages: [], handlers: [], links: [], blockedExternal: new Set() };
  const fail = (where, what) => { failures.push({ where, what }); console.log(`FAIL ${where}: ${what}`); };
  let timedOut = false;
  const overTime = () => {
    if (Date.now() < deadline) return false;
    if (!timedOut) { timedOut = true; fail("smoke", `time limit of ${opts.timeLimit} s reached; the rest was not checked`); }
    return true;
  };
  const url = (p) => new URL(p, origin).toString();

  const getJson = async (p) => {
    try {
      const r = await fetch(url(p), { signal: AbortSignal.timeout(30_000) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };

  const { pages, handlers } = appRoutes(opts.appDir);
  const ctx = await discover(getJson);
  console.log(`base ${origin}; ${pages.length} page routes, ${handlers.length} route handlers; samples: tip ${ctx.tip ?? "none"}, ` +
    `pool ${ctx.pool ?? "none"}, fork ${ctx.fork ? `${ctx.fork.height}/${ctx.fork.kind}` : "none"}`);

  const browser = await chromium.launch();
  const links = new Map();   // in-app link path -> page it was found on
  const visited = new Set();

  async function visit(p, { allow404 = false } = {}) {
    if (visited.has(p) || overTime()) return;
    visited.add(p);
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = [];
    page.on("pageerror", (err) => errs.push(`${isHydration(err.message) ? "hydration error" : "uncaught error"}: ${err.message.split("\n")[0]}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const loc = msg.location()?.url ?? "";
      // The browser's own note on a failed or 4xx/5xx request: judged by the response and requestfailed handlers.
      if (text.startsWith("Failed to load resource")) return;
      if (CONSOLE_ALLOW.some((a) => a.match.test(text))) return;
      errs.push(`${isHydration(text) ? "hydration error" : "console error"}: ${text.split("\n")[0].slice(0, 300)}${loc ? ` (${loc})` : ""}`);
    });
    page.on("response", (r) => {
      const status = r.status();
      if (!r.url().startsWith(origin) || status < 400) return;
      const rel = r.url().slice(origin.length);
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) return;   // the page itself: judged below
      const allowed = status < 500 && RESPONSE_ALLOW.some((a) => a.match.test(rel) && a.status === status && (!a.noData || ctx.tip === null));
      if (!allowed) errs.push(`request ${rel} returned ${status}`);
    });
    page.on("requestfailed", (r) => {
      const why = r.failure()?.errorText ?? "";
      // Aborted when the page is closed or navigates (the live stream, in-flight fetches): not a failure.
      if (r.url().startsWith(origin) && !/ERR_ABORTED/.test(why)) errs.push(`request ${r.url().slice(origin.length)} failed: ${why}`);
    });
    await page.route("**/*", (route) => {
      const u = route.request().url();
      if (opts.allowExternal || u.startsWith(origin) || u.startsWith("data:") || u.startsWith("blob:")) return route.continue();
      results.blockedExternal.add(new URL(u).host);
      return route.abort("failed");
    });
    const t0 = Date.now();
    let status = 0;
    try {
      const res = await page.goto(url(p), { waitUntil: "load", timeout: 45_000 });
      status = res?.status() ?? 0;
      await page.waitForTimeout(opts.settle * 1000);
      const hrefs = await page.$$eval('a[href^="/"]', (as) => as.map((a) => a.getAttribute("href")));
      for (const h of hrefs) {
        if (!h || h.startsWith("//")) continue;
        const u = new URL(h, origin);
        const key = u.pathname + u.search;
        if (!links.has(key)) links.set(key, p);
      }
      if (opts.mobileOverflow && status === 200 && !isMobileOverflowAllowed(p)) {
        await page.setViewportSize(MOBILE_VIEWPORT);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const measurement = await page.evaluate(collectMobileOverflow, MOBILE_OVERFLOW_TOLERANCE_PX);
        for (const e of evaluateMobileOverflow(measurement, MOBILE_OVERFLOW_TOLERANCE_PX)) errs.push(e);
      }
    } catch (err) {
      errs.push(`did not load: ${err.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
    const okStatus = status > 0 && (status < 400 || (allow404 && status === 404));
    if (status && !okStatus) errs.unshift(`status ${status}`);
    results.pages.push({ path: p, status, ms: Date.now() - t0, errors: errs });
    if (errs.length) for (const e of errs) fail(`page ${p}`, e);
    else console.log(`ok   page ${p} ${status}${status === 404 ? " (no data for this sample)" : ""}`);
  }

  // 1. Static pages, collecting in-app links. 2. Dynamic pages: samples, plus links found that match the route.
  await pool(pages.filter((r) => !isDynamic(r)), opts.concurrency, (r) => visit(r));
  const dynamicVisits = [];
  for (const r of pages.filter(isDynamic)) {
    const re = routeRegex(r);
    const fromLinks = [...links.keys()].map((k) => k.split("?")[0]).filter((k, i, a) => re.test(k) && a.indexOf(k) === i);
    const samples = [...(PAGE_SAMPLES[r]?.(ctx) ?? []), ...fromLinks.slice(0, 5).map((p) => ({ path: p, data: true }))];
    if (!samples.length) { fail(`page ${r}`, "no sample value: add one to PAGE_SAMPLES in web/smoke/run.mjs"); continue; }
    for (const smp of samples) dynamicVisits.push(smp);
  }
  await pool(dynamicVisits, opts.concurrency, (smp) => visit(smp.path, { allow404: !smp.data }));
  // Pages found by links during the dynamic pass (e.g. a sample's own links) are checked as links below.

  // 3. Route handlers.
  async function callHandler(u) {
    if (overTime()) return;
    const t0 = Date.now();
    const errs = [];
    let status = 0, type = "";
    try {
      const r = await fetch(url(u), { signal: AbortSignal.timeout(30_000), headers: { accept: "*/*" } });
      status = r.status;
      type = r.headers.get("content-type") ?? "";
      if (status >= 500) errs.push(`status ${status}`);
      if (type.includes("text/event-stream")) {
        // The live stream: it must send something (an event or the keepalive comment) soon after opening.
        const reader = r.body.getReader();
        const first = await Promise.race([reader.read(), new Promise((res) => setTimeout(() => res(null), 20_000))]);
        if (!first || first.done || !first.value?.length) errs.push("stream sent nothing within 20 s");
        await reader.cancel().catch(() => {});
      } else {
        const body = await r.text();
        if (type.includes("json")) {
          try { JSON.parse(body); } catch { errs.push(`content type ${type} but the body is not JSON`); }
        }
      }
    } catch (err) {
      errs.push(`request failed: ${err.message}`);
    }
    results.handlers.push({ url: u, status, type, ms: Date.now() - t0, errors: errs });
    if (errs.length) for (const e of errs) fail(`GET ${u}`, e);
    else console.log(`ok   GET ${u} ${status} ${type.split(";")[0]}`);
  }
  const handlerCalls = [];
  for (const r of handlers) {
    const urls = handlerUrls(r, ctx);
    if (!urls) { fail(`route ${r}`, "no sample value: add one to API_SAMPLES in web/smoke/run.mjs"); continue; }
    handlerCalls.push(...urls);
  }
  await pool(handlerCalls, opts.concurrency, callHandler);

  // 4. In-app links not already opened as pages: status < 400, following at most 5 redirects.
  async function checkLink([p, from]) {
    if (overTime()) return;
    let current = url(p), status = 0;
    const seen = new Set();
    try {
      for (let hop = 0; ; hop++) {
        if (seen.has(current)) { fail(`link ${p} (on ${from})`, "redirect loop"); return; }
        seen.add(current);
        const r = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
        status = r.status;
        await r.body?.cancel().catch(() => {});
        if (status < 300 || status >= 400) break;
        if (hop >= 5) { fail(`link ${p} (on ${from})`, "more than 5 redirects"); return; }
        current = new URL(r.headers.get("location"), current).toString();
      }
    } catch (err) {
      fail(`link ${p} (on ${from})`, `request failed: ${err.message}`);
      return;
    }
    results.links.push({ path: p, from, status });
    if (status >= 400) fail(`link ${p} (on ${from})`, `status ${status}`);
    else console.log(`ok   link ${p} ${status}`);
  }
  await pool([...links].filter(([p]) => !visited.has(p)), opts.concurrency, checkLink);

  await browser.close();
  const blocked = [...results.blockedExternal].sort();
  if (blocked.length) console.log(`blocked requests to other origins (not failures): ${blocked.join(", ")}`);
  console.log(`\n${results.pages.length} pages, ${results.handlers.length} route calls, ${links.size} in-app links found ` +
    `(${results.links.length} not opened as pages, checked); ${failures.length} failure(s)`);
  if (opts.out) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(opts.out, JSON.stringify({ base: origin, samples: ctx, ...results, blockedExternal: blocked, failures }, null, 2));
  }
  process.exit(failures.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
