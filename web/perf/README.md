# Client performance harness (`npm run perf`)

The stream sends raw templates and the **browser does all the processing and drawing**, so what a page costs in CPU,
memory and main-thread blocking is user experience. This harness measures it, reproducibly, and CI reports it on every
pull request that touches `web/` (`.github/workflows/perf.yml`).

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
- Per page, median of several runs:

| Metric | Meaning |
|---|---|
| Load script (s) | Script time from navigation until settled (history pre-fill drawn) |
| Load longest task (ms) | Longest main-thread block while loading: a frozen page |
| Streaming CPU (%) | Main-thread busy share while the stream runs |
| Streaming long tasks / longest (ms) | Blocks > 50 ms while streaming: jank |
| FPS | Frames rendered while streaming |
| Heap (MB) / Heap growth (MB) | JS heap after GC at the end, and its growth over the streaming window (a leak signal) |
| DOM nodes | Size of the document |

## Run it
```bash
cd web
npm run build && ENABLE_REDESIGN=true npx next start -p 3100 -H 127.0.0.1 &
ENABLE_REDESIGN=true npm run perf -- --base-url http://127.0.0.1:3100              # all default pages (redesign)
ENABLE_REDESIGN=true npm run perf -- --base-url http://127.0.0.1:3100 --pages /,/timing --runs 5 --stream 60
```
Playwright needs Chromium: `npx playwright install --with-deps chromium` (or run inside the
`mcr.microsoft.com/playwright` image of the same version).

When `ENABLE_REDESIGN=true` is set in the environment (or `--redesign` is passed), the harness verifies that `/` on
each target server actually serves the redesigned DOM (`data-redesign` on `<html>` and `header[data-topbar]`) before
and during measurement, so it fails fast instead of silently measuring the classic pages (#455). Since #456, setting
`ENABLE_REDESIGN=true` at run time is enough — no separate build is needed. Omit `ENABLE_REDESIGN` (or pass
`--no-redesign`) to measure the classic pages.

Options: `--pages` (comma-separated paths), `--runs`, `--redesign` / `--no-redesign` (override `ENABLE_REDESIGN` DOM
check), `--connections-all` (the realtime table's "Connections: All" setting on; the replayed stream then sends second-connection work), `--settle` / `--stream` (seconds), `--rate` (templates/s),
`--cpu` (throttling factor, 1 = off), `--out` (JSON), `--markdown`, `--label`, `--compare-url <url>` with
`--compare-label` / `--compare-out` (measure a second build alternately and compare, below), `--compare <base.json>`
(compare with an earlier results file; changes beyond noise are marked ⚠️ / ✅), `--profile <dir>` (CPU profiles of the load and stream phases; open them in Chrome DevTools,
and use a `next dev` server when you need readable function names).

## Comparing branches
Build both and serve them on two ports (with `ENABLE_REDESIGN=true`, as CI does). One process then measures both,
alternating run by run within each page (base, branch | branch, base | base, branch …), so drift on the machine lands
on both sides instead of on whichever pass ran second:
```bash
ENABLE_REDESIGN=true npm run perf -- --base-url http://127.0.0.1:3100 --label branch \
  --compare-url http://127.0.0.1:3102 --compare-label main --out branch.json --compare-out main.json --markdown perf.md
```
`--out` gets the `--base-url` build's results, `--compare-out` (default `perf-compare.json`) the other's, and the table
marks the branch's changes beyond noise with ⚠️ / ✅. CI does exactly this for each PR (base = the PR's base commit)
and posts the table as a comment. With `--profile <dir>`, each side's profiles go to `<dir>/primary` and
`<dir>/compare`.

You can also compare against an earlier results file: `--compare main.json` instead of `--compare-url`. The two
were then measured at different times, so expect more noise.

### Main-vs-main self-check (side-bias check)
After changing the harness, verify that measuring one build against itself produces **0 flags** (no ⚠️ or ✅) on `/`
and other pages (#442):
```bash
cd web
npm run build
ENABLE_REDESIGN=true npx next start -p 3100 -H 127.0.0.1 > /tmp/perf-a.log 2>&1 &
ENABLE_REDESIGN=true npx next start -p 3102 -H 127.0.0.1 > /tmp/perf-b.log 2>&1 &
ENABLE_REDESIGN=true npm run perf -- --base-url http://127.0.0.1:3100 --label primary \
  --compare-url http://127.0.0.1:3102 --compare-label compare --pages /,/timing,/height/900000 --runs 3
```
(Or point both URLs at the same server via `http://127.0.0.1:3100` vs `http://localhost:3100`.) Any systematic flag
indicates harness-side state leaking across runs.

## When adding a page or visual
Add its path to the default `--pages` in `run.ts` if it's a primary view. If it needs another API, answer it in
`run.ts`'s route handler from the fixture. Follow the performance rules in `web/visuals/AGENTS.md`.
