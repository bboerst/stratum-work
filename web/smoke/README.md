# Smoke test (`web/smoke`)

Uses the site as a visitor would, before a release: every page opened in Chromium, every route handler called. CI runs
it on every pull request that touches `web/` or `db/` (`.github/workflows/smoke.yml`).

## What it checks
`run.mjs` takes a base URL and:
- opens **every page route** (`web/app/**/page.tsx`). Dynamic segments are filled from the site's own API (the tip
  height, a fork episode, a pool) and from in-app links found on other pages (every visual on `/v`). A new dynamic route
  with no sample fails, saying where to add one (`PAGE_SAMPLES` in `run.mjs`);
- fails a page on: status >= 400 (a 404 is accepted only for a fallback sample when the site has no data), an uncaught
  page error, a console error, a React hydration error, a same-origin request that fails or returns >= 500 (or a 4xx
  not listed in `RESPONSE_ALLOW`);
- checks **mobile layout overflow** on every 200 page (unless `--no-mobile-overflow` is passed or the route is listed
  in `MOBILE_OVERFLOW_ALLOW` in `mobileOverflow.mjs`): after desktop link collection, resizes to `360×800` (inside the
  `700px` phone breakpoint), waits for layout reflow, and fails on document horizontal overflow
  (`scrollWidth > clientWidth + 1`) or visible table headers (`th`, `[role="columnheader"]`) not inside an
  `overflow-x: auto|scroll` container that overflow their own box, a non-scrollable clipping ancestor, or the viewport;
- checks every **in-app link** (`a[href^="/"]`) found on the pages: status < 400, at most 5 redirects, no loop;
- calls **every route handler** (`web/app/**/route.ts`: the API, `/llms`, link-preview images) with GET and the sample
  parameters in `API_SAMPLES`: no 5xx, and a body that parses when the content type says JSON. `/api/stream` must open
  and send a first event or keepalive.

Allowed console errors and 4xx responses are listed in `run.mjs` (`CONSOLE_ALLOW`, `RESPONSE_ALLOW`), and any mobile
overflow exemptions in `mobileOverflow.mjs` (`MOBILE_OVERFLOW_ALLOW`), each with its reason. Requests to other origins
are blocked and listed, not failures (`--allow-external` lets them through).

It only reads: GET requests, two at a time (`--concurrency`), within a time limit (`--time-limit`, default 600 s), so it
can also run against a deployed site:
```bash
cd web && npx playwright install chromium     # once
node smoke/run.mjs --base-url https://dev.example.org [--out smoke.json]
```

## In CI (and locally the same way)
`ci.sh` runs everything in throwaway containers (needs Docker): TimescaleDB with the migrations and a synthetic seed
(`seed.ts`, built from `web/perf/fixture.ts`: made-up pools, 24 blocks with templates, a stale block, an unknown parent,
another chain, template-set counts), RabbitMQ, then the production build started two ways and crawled:

| Run | Database | Setting |
|---|---|---|
| seeded | seeded | (defaults) |
| empty | migrated, no rows | (defaults) |

```bash
web/smoke/ci.sh          # results (smoke-<run>.json), server logs and seed.sql in ./smoke-out
```
CI uploads `smoke-out` as the `smoke-results` artifact.

## When a page or route is added
- A static page or route handler without parameters is covered automatically.
- A dynamic page: add its sample to `PAGE_SAMPLES` unless pages link to it. A route handler with parameters or dynamic
  segments: add its URLs to `API_SAMPLES`.
- If the page needs data the seed doesn't have, add it to `seed.ts` (synthetic only: this repository is public).
