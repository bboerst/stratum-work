# Visuals: how to add one

Guide for agents and humans adding a visualization to stratum.work (#157). A visual is **one folder** in
`web/visuals/<id>/`. The app provides everything around it: the route (`/v/<id>`), its entry in the view switcher and on `/v`, the frame
(title, description, settings, full screen, "about"), the settings panel and the data. You write the data shaping and
the drawing.

## Quick start
```bash
cd web
npm run new-visual fee-bands "Fee bands" pools   # scaffolds web/visuals/fee-bands/ and registers it (status "lab")
npm test                                    # the scaffold's test passes out of the box
npm run dev                                 # open http://localhost:3000/v/fee-bands
```
Then edit `meta.ts` (title, description, icon), `selectors.ts` (data) and `<Name>.tsx` (drawing), and set `status`
when it's ready.

## Design principle
Simple, in the spirit of mempool.space: a visual should be clear enough from its data that it needs no explanation.
- **One question.** State the question the visual answers in one line, in the PR body. If you can't, don't build
  it. Lead with what is notable; don't chart the normal state (every pool on the tip).
- **Minimal text.** A title and at most one short line. No explanatory paragraphs: link the reasoning in
  [`docs/methodology.md`](../../docs/methodology.md) instead (a small info icon).
- **Colour and shape carry the meaning**, with a tiny legend of coloured dots. Few numbers; large, clear marks.
- **Details on hover or click**, never inline: compact tooltips, a selected item's one-line header, lists collapsed
  behind a toggle.
- Calm, dark-first styling with the app's theme tokens and generous spacing.

## The contract
A visual has two files the app reads:
- `meta.ts` exports `defineVisualMeta({...})`: what the navigation lists. Keep it to these fields and an icon import:
  the menu on every page imports every visual's meta, so anything heavier here slows every page.
- `index.ts` exports `defineVisual({ ...meta, settings, component, about })` (`framework/types.ts`). Its code loads
  only when the visual's page opens.

| Field | File | What |
|---|---|---|
| `id` | meta | URL-safe, unique. The route is `/v/<id>`. |
| `title`, `description` | meta | Shown in the frame and the navigation. One sentence for the description. |
| `icon` | meta | A `lucide-react` icon. |
| `status` | meta | Every visual is listed. `lab`: early, not yet verified (a "lab" badge, dashed card on `/v`). `beta`: verified, still changing (a "beta" badge). `stable`: no badge. |
| `category` | meta | Groups it in the view switcher and on `/v`: one of the closed list in `framework/categories.ts` (labels and order live there). Never in the URL. A new category is a change to that file, not a free string. |
| `settings` | index | A schema (`settings.ts`), see below. |
| `component` | index | Receives `{ settings, instanceKey, standalone }`. |
| `about` | index | Optional paragraphs: how to read it, caveats. Shown collapsed under the visual. |

Register it in `registry.ts`: the meta import and its line in `visualLoaders` (the scaffold does both). Nothing else
in the app changes. Every visual is listed in the view switcher, the one menu in the top bar (`/` opens it), and on
`/v`; the top bar holds no per-visual buttons and no page controls (#386). The pages that predate the framework (Table, Timing, Sankey, Forks) are
entries in `catalog.ts` with their own `href`.

## Checklist for a new or changed visual
Score every visual PR against this, including small changes to a chart, colour, axis, legend or copy. Put the score
in the PR body; an item that doesn't apply says why.

| # | Item | What a reviewer looks for |
|---|---|---|
| 1 | **Simple** (see "Design principle"): title and at most one short line, a legend listing only colours that appear, details on hover or click, one idea. | No prose paragraphs in the component; `about` short or absent; legend built from the data's categories. |
| 2 | **No numbers that barely vary** (rewards, seconds since update) and no "last updated" clocks. A silent feed should read as offline, not as stale work. | Each new column or label changes meaningfully across rows. |
| 3 | **Same encoding for every pool.** No title, colour, band, annotation or call-out that singles out a named pool. Pool names appear only as row or series labels and in hovers; categories ("block never published") apply to every pool alike. | No pool-name strings in components or selectors; colours from `poolColor()` or category tokens. |
| 4 | **Per pool first.** The default breakdown is per pool (or per template provider); network-wide or per-height totals come second. Say when the pool named isn't who chose the transactions (proxy pools, providers). | The default setting groups by pool or provider. |
| 5 | **Bitcoin time.** Axes, buckets, ranges and filters in heights, 2,016-block epochs or "last N blocks". Dates and clock times only in hovers or a secondary line; sub-block timing in ms. | No day/week/month ranges or date axes; range settings in blocks. |
| 6 | **Glossary words** ([`docs/glossary.md`](../../docs/glossary.md)): feed, pool, template provider, operator, proxy pool, connection, episode, fork, race, active chain, tip, excluded/filtered/duplicate. Not "backend" for a provider, "canonical" or "winner", "hidden", or "shares" for proportions. | UI copy, legend, tooltips, setting labels. |
| 7 | **Kinds of values.** A value that is inferred or modelled (needs an assumption) says so in its hover; it is never mixed silently with observed values. No operator is named from template data alone. | Tooltip text for derived values. |
| 8 | **Coverage.** Counts and shares carry what the data couldn't see (blocks unseen, unidentified, unproven), at least on hover. | A coverage figure next to any count or share of blocks. |
| 9 | **Performance** (see "Performance"): pure selectors with `useMemo`, per-template caches by identity, capped marks, canvas past a few thousand marks. | The CI perf comment shows no regression in streaming CPU, longest task or heap growth; a primary visual's path is in the harness. |
| 10 | **Methodology in the same PR.** A change to how something is measured, grouped or shown updates [`docs/methodology.md`](../../docs/methodology.md): how and why, limits, which values are inferred. No explanatory page or nav item in the app. | `docs/methodology.md` in the diff when meaning changes. |
| 11 | **Excluded pools.** Data comes only through the `framework/data.ts` hooks, which keep excluded pools out of live streaming and include them in analysis at heights at or below the tip. | No direct `/api` fetch or stream in the visual; a new API route is covered by `pgExclusionInvariant.test.ts`. |
| 12 | **Nothing dropped silently.** Every filter is countable (shown on hover or in `about`); a gap in the data looks like a gap, not like absent behaviour. | Selectors return what they dropped; empty and loading states use `<VisualMessage>` saying what's missing. |
| 13 | **Public repository.** Synthetic test data only; no pool lists, endpoints, hostnames or infrastructure; text from pools rendered as text. | Test fixtures, copy, comments. |

## Settings
Declare them; never build settings UI. Types: `boolean`, `number` (`min`, `max`, `step`, `unit`), `enum`
(`options`). Give each a `label`, a `default`, and `help` when it isn't obvious.

```ts
export const feeBandsSettings = {
  heights: { type: "number", label: "Heights", default: 3, min: 1, max: 3 },
  scale: { type: "enum", label: "Scale", default: "log", options: [{ value: "log", label: "Log" }, { value: "linear", label: "Linear" }] },
} as const satisfies SettingsSchema;
```
The frame renders the panel, validates values, keeps them in the URL (shareable links, non-defaults only) and in
browser storage (the viewer's last choice). `settings` in your component is typed from the schema.

## Data
Use the hooks in `framework/data.ts`; never fetch APIs or open the stream in a visual.
- `useTemplates({ heights })`: recent Bitcoin templates (live stream + history prefill) for the pools the viewer has
  selected, oldest first, plus `currentHeight`, `tipHeight`, `loading`. Flood protection and the
  pool blacklist are already applied.
- Shared decoding lives in `web/utils/`: `coinbaseParser.ts` (scriptSig segments: height, pool time, tags, AuxPoW,
  extranonce placement; outputs by byte range), `bitcoinUtils.ts` (outputs, OP_RETURN protocols). Use them instead
  of re-parsing.
- Need another source (blocks, history by height range, infra metrics)? Add a hook to `framework/data.ts`, so every
  visual gets it.

## Drawing
- **D3 for scales, axes math, shapes; React for the DOM** (render SVG elements in JSX). No `d3.select` into React
  nodes. Canvas is fine past a few thousand marks.
- Size to the container: `useElementWidth()`, not the window. Your visual may share a page with others.
- Colours: `poolColor(pool)` (`framework/poolColors.ts`) so a pool has the same colour everywhere. Use
  `currentColor` / theme classes for text and axes, so light and dark themes both work.
- Empty and loading states: `<VisualMessage>`. Say what's missing ("No pool pushed a timestamp in the last 3
  heights yet"), not just "No data".
- Accessibility: give the `<svg>` `role="img"` and a `<desc>`; use `instanceKey` for element ids.
- Text from templates is untrusted (it comes from pools): render it as text in JSX, never as HTML.

## Performance
- Keep data shaping in `selectors.ts`: pure functions, `useMemo` on the inputs from the hooks. The buffer updates at
  most every 150 ms, but can hold thousands of templates.
- Cache per-template work by object identity (`WeakMap<StratumV1Data, …>`): buffered templates don't change.
- Cap what you draw (e.g. the last N points per pool) and say so in the UI if it matters.

Measure it: `npm run perf` (`web/perf/README.md`) reports load time, main-thread blocking, streaming CPU, FPS and
memory per page; CI posts it on every web PR. Add a primary visual's path to the harness's default pages.

## Tests
`__tests__/<name>.test.ts` next to the visual: unit-test the selectors with **synthetic** templates (never real
coinbases, pool names or endpoints: this repository is public). `npm test`, `npx tsc --noEmit`, `npm run lint`.

## Sharing a page later
Visuals are built to be composable: a visual gets its settings and an `instanceKey` as props and reads data through
shared hooks, and the frame takes a `queryPrefix` so two instances keep separate settings in one URL. Don't rely on
a page-level menu or on being the only visual on the page.

## Example
`pool-clocks/`: the pool's pushed coinbase time vs ntime or our receive time, per pool, with a similar-clock hint.
