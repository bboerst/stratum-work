# Visuals: how to add one

A visual is one folder, `web/visuals/<id>/`; the app provides the route (`/v/<id>`), navigation, frame, settings
panel and data. The contract is typed in `framework/types.ts`; the lint rules (`eslint.config.mjs`) and
`__tests__/conventions.test.ts` check the mechanical rules. Example: `pool-clocks/`.

```bash
cd web
npm run new-visual fee-bands "Fee bands" pools   # scaffolds and registers it (status "lab"), test included
npm test && npx tsc --noEmit && npm run lint
```

Data comes from the hooks in `framework/data.ts` (add a hook there for a new source). Decode coinbases with
`web/utils/coinbaseParser.ts` and `bitcoinUtils.ts`; colours from `poolColor()`; empty and loading states with
`<VisualMessage>` saying what's missing. Data shaping goes in pure `selectors.ts` functions, unit-tested with
synthetic templates, memoised on the hook output; cache per-template work by object identity and cap the marks.

## Judgment the checks can't make
Put the one-line question and this score in the PR body (an item that doesn't apply says why).

1. **One question, simple.** If you can't state it in one line, don't build it. Lead with what is notable, not the
   normal state. Title plus at most one short line; colour and shape carry the meaning; details on hover or click.
2. **No numbers that barely vary** and no "last updated" clocks; a silent feed reads as offline.
3. **Same encoding for every pool.** Nothing singles out a named pool; names only as labels and in hovers.
4. **Per pool first** (or per template provider); network totals second. Say when the named pool didn't choose the
   transactions (proxy pools, providers).
5. **Bitcoin time:** ranges in heights, epochs or "last N blocks"; dates only in hovers; sub-block timing in ms.
6. **Glossary words** ([docs/glossary.md](../../docs/glossary.md)) in all copy, legends and setting labels.
7. **Inferred values say so** in their hover and are never mixed silently with observed ones. No operator is named
   from template data alone.
8. **Coverage:** counts and shares carry what the data couldn't see (unseen, unidentified), at least on hover.
9. **Nothing dropped silently:** every filter is countable; a gap in the data looks like a gap.
10. **Methodology in the same PR:** a change to how something is measured, grouped or shown updates
    [docs/methodology.md](../../docs/methodology.md). No explanatory pages in the app.
11. **Performance:** `npm run perf` ([web/perf/README.md](../perf/README.md)) shows no regression.
