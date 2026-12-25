# Client performance harness (`npm run perf`)

The stream sends raw templates and the **browser does all the processing and drawing**, so what a page costs in CPU,
memory and main-thread blocking is user experience. This harness measures it, reproducibly, and CI reports it on every
pull request that touches `web/` runtime code or the perf harness (`.github/workflows/perf.yml`; test-only and doc-only
PRs skip it).

## What it does
- Drives Chromium (Playwright) against a **running production build**, with the CPU throttled (×4 by default) to stand
  in for an ordinary laptop.
- Answers every `/api` call from a **deterministic synthetic fixture** (`fixture.ts`): 30 made-up pools with realistic
  coinbases (height, a pushed clock on some pools, tags, extranonce, witness and merge-mining outputs) and shared merkle
  branches. Every individual measurement gets its own fresh `Fixture` and local SSE replay server so no stream history,
  PRNG state or wall-clock prefill boundary can leak between runs (#442). No database, and no real data (this
  repository is public).
- Replays the live stream from a local SSE server at a fixed rate (10 templates/s), with a new block halfway through:
  every pool sends new work at once, as on the real site.
- Answers history (`/api/realtime-prefill`) as a database fed by the same collectors would: the same rows on every
  read, and every template the stream has sent, a second after sending it. So a history re-read after a gap
  (lib/gapBackfill.ts) finds what the page already has, as on the real site.
- Splits each run into **load** and **streaming** on the page's own readiness signal (`lib/perfReady.ts`, #362): each
  page and data provider registers gates (`data-perf-ready="true"` and `window.__perf.ready` after two paint frames
  once history pre-fill and initial page data are drawn), bounded by `--ready-timeout` (30 s default; fails loudly with
  pending-gate diagnostics on timeout). Older builds without `header[data-topbar][data-perf-signal]` fall back to the
  fixed `--settle` wait (5 s default) so comparisons across pre-#362 commits still work. The replay server's halfway
  block burst starts relative to the streaming window start, so it always lands halfway through streaming regardless of
  load duration.
- Per page, median of several runs:

| Metric | Meaning |
|---|---|
| Load script (s) | Script time from navigation until page-ready (history pre-fill and initial view drawn) |
| Load longest task (ms) | Longest main-thread block while loading: a frozen page |
| Streaming CPU (%) | Main-thread busy share while the stream runs |
| Streaming long tasks / longest (ms) | Blocks > 50 ms while streaming: jank |
| FPS | Frames rendered while streaming |
| Heap (MB) / Heap growth (MB) | JS heap after GC at the end, and its growth over the streaming window (a leak signal) |
| DOM nodes | Size of the document |

## Run it
```bash
cd web
npm run build && npx next start -p 3100 -H 127.0.0.1 &
npm run perf -- --base-url http://127.0.0.1:3100              # all default pages
npm run perf -- --base-url http://127.0.0.1:3100 --pages /,/timing --runs 5 --stream 60
```
Playwright needs Chromium: `npx playwright install --with-deps chromium` (or run inside the
`mcr.microsoft.com/playwright` image of the same version).

Options: `--pages` (comma-separated paths), `--shard <i>/<n>` (1-based shard slice of the page list, round-robin so
heavier early pages spread across shards; combine shard outputs with `perf/merge.ts`), `--runs`, `--connections-all` (the realtime table's "Connections: All" setting on; the replayed stream then sends second-connection work), `--ready-timeout` (seconds, bounded timeout for the page-ready signal, default 30), `--settle` (seconds, legacy fallback wait for pre-#362 builds without `data-perf-signal`, default 5), `--stream` (seconds), `--rate` (templates/s),
`--cpu` (throttling factor, 1 = off), `--out` (JSON), `--markdown`, `--label`, `--compare-url <url>` with
`--compare-label` / `--compare-out` (measure a second build alternately and compare, below), `--compare <base.json>`
(compare with an earlier results file; changes beyond noise are marked ⚠️ / ✅), `--profile <dir>` (CPU profiles of the load and stream phases; open them in Chrome DevTools,
and use a `next dev` server when you need readable function names).

## Comparing branches
Build both and serve them on two ports. One process then measures both,
alternating run by run within each page (base, branch | branch, base | base, branch …), so drift on the machine lands
on both sides instead of on whichever pass ran second:
```bash
npm run perf -- --base-url http://127.0.0.1:3100 --label branch \
  --compare-url http://127.0.0.1:3102 --compare-label main --out branch.json --compare-out main.json --markdown perf.md
```
`--out` gets the `--base-url` build's results, `--compare-out` (default `perf-compare.json`) the other's, and the table
marks the branch's changes beyond noise with ⚠️ / ✅. CI does exactly this for each PR (base = the PR's base commit)
and posts the table as a comment. With `--profile <dir>`, each side's profiles go to `<dir>/primary` and
`<dir>/compare`.

You can also compare against an earlier results file: `--compare main.json` instead of `--compare-url`. The two
were then measured at different times, so expect more noise.

### Sharding across runners
CI runs `.github/workflows/perf.yml` across 4 parallel `measure` shards (`--shard 1/4` .. `--shard 4/4`). Each shard
still measures both builds alternately run by run within each assigned page on the same runner, so runner drift cancels
out per page. A final `perf` job merges the shard JSONs back into canonical page order and posts the single sticky PR
comment:
```bash
# Run shards (e.g. on separate runners)
npm run perf -- --base-url http://127.0.0.1:3100 --label branch --out branch-shard-1.json \
  --compare-url http://127.0.0.1:3102 --compare-label main --compare-out main-shard-1.json --shard 1/4

# Combine all shards into one JSON pair and markdown report
npm run perf:merge -- --pr branch-shard-*.json --base main-shard-*.json \
  --out branch.json --compare-out main.json --markdown perf.md
```
`perf/merge.ts` verifies that all shards `1..n` are present with matching options and disjoint page coverage, restores
the canonical `DEFAULT_PAGES` order, and renders the exact same report as an unsharded run. Pass `--fail-on-regression`
to exit non-zero if any metric is worse than base beyond noise (default exits 0, matching `run.ts`).

### Main-vs-main self-check (side-bias check)
After changing the harness, verify that measuring one build against itself produces **0 flags** (no ⚠️ or ✅) on `/`
and other pages (#442):
```bash
cd web
npm run build
npx next start -p 3100 -H 127.0.0.1 > /tmp/perf-a.log 2>&1 &
npx next start -p 3102 -H 127.0.0.1 > /tmp/perf-b.log 2>&1 &
npm run perf -- --base-url http://127.0.0.1:3100 --label primary \
  --compare-url http://127.0.0.1:3102 --compare-label compare --pages /,/timing,/height/900000 --runs 3
```
(Or point both URLs at the same server via `http://127.0.0.1:3100` vs `http://localhost:3100`.) Any systematic flag
indicates harness-side state leaking across runs.

## When adding a page or visual
Add its path to `DEFAULT_PAGES` in `perf/fixture.ts` (re-exported by `run.ts`, picked up automatically by `--shard` and
`merge.ts`) if it's a primary view, and register its readiness gate with
`usePerfGate` (`{ page: true }` on the route's page component; `lib/perfReady.ts`) so `run.ts` knows when its initial
data is drawn. If it needs another API, answer it in `run.ts`'s route handler from the fixture. Follow the performance
rules in `web/visuals/AGENTS.md`.
