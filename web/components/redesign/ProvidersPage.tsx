"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useTemplateProviders } from "@/visuals/framework/data";
import { coalition, countText, marginText, rangeReason, type Coalition, type ThresholdCoalition } from "@/lib/cooperate";
import { baseName, providerChart } from "@/lib/homeProviders";
import { poolColour } from "@/lib/poolPalette";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS } from "@/lib/templateProviders";
import {
  defaultEpoch, epochColumns, epochDates, epochDetail, epochHeights, epochPath, pct, plural,
  type EpochColumn, type ProviderRow,
} from "@/lib/providersPage";
import ProvidersChart, { bandFill, PROVIDERS_CHART_MIN_H, PROVIDERS_CHART_MIN_W, useBox } from "./ProvidersChart";
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import h from "./home/Home.module.css";
import f from "./ForksPage.module.css";
import p from "./ProvidersPage.module.css";

// The Template providers page (#467, #478; app/providers/page.tsx):
//
//   the chart       the Home tile's chart (./ProvidersChart.tsx, one component for both), drawn larger: block share
//                   per template provider, one stacked column per difficulty epoch over all counted history; a column
//                   is clickable and the selected epoch outlined (‹ › and the arrow keys step)
//   one epoch       its providers in the chart's colours: blocks, the feeds each serves, the pools its templates pay;
//                   the providers needed for 50% (lib/cooperate.ts, as on Home)
//
// Data only through visuals/framework/data.ts (useTemplateProviders); the bands are lib/homeProviders.ts's and the rows
// and words lib/providersPage.ts's, so the page says what today's page and its link previews say (docs/methodology.md,
// "Template providers").

const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#template-providers";
const EPOCH = 2016;
const fmt = (n: number) => n.toLocaleString("en-US");
const epochNo = (c: EpochColumn) => Math.floor(c.first / EPOCH);

/** The count's words: "3 operators", "2–3 operators". */
const needText = (t: ThresholdCoalition) => `${countText(t)} operator${t.k === 1 && t.lo === t.hi ? "" : "s"}`;

/** Detailed tap/hover explanation for a threshold (> 1/2 or > 1/3). */
function thresholdTip(c: Coalition, t: ThresholdCoalition, label: string): string {
  if (t.k === null) return "";
  const parts: string[] = [];
  const m = marginText(t, c.tot, label);
  if (m) parts.push(`${m}.`);
  const why = rangeReason(t, c.partialPairs);
  if (why) parts.push(why);
  if (t.provenLo !== null && t.provenHi !== null) {
    parts.push(`Moving all unproven blocks gives ${t.provenLo}–${t.provenHi}.`);
  }
  parts.push("Modelled: template providers whose nodes pay the same identified pool count as one operator; miner-built blocks count per creator.");
  return parts.join(" ");
}

/** Detailed tap/hover breakdown of block credit coverage in this epoch. */
function coverageTip(c: Coalition): string {
  const unplaced = c.notCollected + c.several + c.unidentified;
  const parts: string[] = [];
  if (c.proven !== null) {
    parts.push(`${plural(c.proven, "block")} (${pct(c.proven, c.tot)}) proven by a unique exact transaction-set match`);
    if (c.tiebreak && c.tiebreak > 0) parts.push(`${plural(c.tiebreak, "block")} (${pct(c.tiebreak, c.tot)}) matched several providers (payer tiebreak)`);
    if (c.byName && c.byName > 0) parts.push(`${plural(c.byName, "block")} (${pct(c.byName, c.tot)}) credited by pool name fallback`);
  }
  if (c.minerBuilt > 0) parts.push(`${plural(c.minerBuilt, "block")} (${pct(c.minerBuilt, c.tot)}) miner-built`);
  if (unplaced > 0) parts.push(`${plural(unplaced, "block")} (${pct(unplaced, c.tot)}) unplaced`);
  return parts.join(" · ");
}

/** Detailed tap/hover breakdown of unplaced blocks. */
function unplacedTip(c: Coalition): string {
  const parts: string[] = [];
  if (c.notCollected > 0) parts.push(`${plural(c.notCollected, "block")} from pools not on our feeds`);
  if (c.several > 0) parts.push(`${plural(c.several, "block")} matching several providers (none paying the block's pool)`);
  if (c.unidentified > 0) parts.push(`${plural(c.unidentified, "block")} unidentified`);
  return parts.length
    ? `Blocks we can't place: ${parts.join(", ")}.`
    : "Every block in this epoch is placed under a provider or miner-built creator.";
}

const PROVIDER_HINT = "Modelled from identical transaction sets. The name is a label (the paid pool with the most blocks in the group, else its paid pool or feed), not who runs it.";
const NO_FEED_HINT = "No feed is listed here: a feed is listed under the provider of its largest part in the epoch.";
const OTHER_TEXT: Record<string, string> = {
  [NOT_ON_FEEDS]: "Pools we didn't collect templates from: the chart draws their blocks hatched, in the band of the provider whose templates pay that pool, where there is one",
  [SEVERAL_PROVIDERS]: "Blocks whose exact transaction set matched several providers, none of which pays the block's pool",
  unidentified: "No pool identified in the coinbase",
};

/** Minimum epoch block share for an uncollected pool without a chart band to get its own row in epoch details. */
export const UNCOLLECTED_DETAIL_MIN_SHARE = 0.05;

/**
 * Pool colour map for `epochDetail(col, colours)`: every pool with a chart band plus any uncollected pool in
 * "not on our feeds" with at least 5% of this epoch's blocks, so major uncollected pools always appear in share
 * order rather than disappearing into the generic "not on our feeds" row.
 */
export function epochBandColours(col: EpochColumn, bands: Iterable<string>): Map<string, string> {
  const colours = new Map<string, string>();
  for (const b of bands) colours.set(b, poolColour(b));
  if (col.blocks > 0) {
    const uncollectedByPool = new Map<string, number>();
    for (const g of col.groups) {
      if (g.kind !== "other" || g.name !== NOT_ON_FEEDS) continue;
      for (const [pool, n] of g.via) {
        if (n > 0) uncollectedByPool.set(pool, (uncollectedByPool.get(pool) ?? 0) + n);
      }
    }
    for (const [pool, n] of uncollectedByPool) {
      if (!colours.has(pool) && n / col.blocks >= UNCOLLECTED_DETAIL_MIN_SHARE) {
        colours.set(pool, poolColour(pool));
      }
    }
  }
  return colours;
}

/** Calm hover/tap tooltip for a pool row whose templates were not collected in this epoch. */
export function uncollectedRowTip(sinceHeight: number | null): string {
  const base = "Templates not collected from this pool; blocks are credited by coinbase pool rather than a measured template provider.";
  return sinceHeight !== null ? `${base} Not on our feeds since block ${fmt(sinceHeight)}.` : base;
}

/** A row's colour, as the chart draws it: a provider or uncollected pool in its pool colour, the rest in neutrals. */
export function rowFill(r: ProviderRow, bands: ReadonlySet<string>): string {
  if (r.kind === "producer") return bands.has(baseName(r.name)) ? bandFill("provider", baseName(r.name)) : bandFill("others", "");
  if (r.kind === "uncollected") return bandFill("provider", r.name);
  if (r.kind === "miner") return bandFill("miner", "");
  if (r.name === NOT_ON_FEEDS) return bandFill("others", "");
  if (r.name === SEVERAL_PROVIDERS) return bandFill("several", "");
  return bandFill("unidentified", "");
}

function Row({ r, fill, sinceHeight }: { r: ProviderRow; fill: string; sinceHeight: number | null }) {
  const hatched = r.kind === "uncollected" || (r.kind === "other" && r.name === NOT_ON_FEEDS);
  const uncollectedTip = r.kind === "uncollected" ? uncollectedRowTip(sinceHeight) : undefined;
  const nameTip = r.kind === "producer" ? PROVIDER_HINT : r.kind === "uncollected" ? uncollectedTip : OTHER_TEXT[r.name];
  return (
    <tr>
      <td className={`${h.pool} ${p.name}`} {...tipAttrs(nameTip)}>
        <i className={`${p.sq} ${hatched ? p.hatch : ""}`} style={{ backgroundColor: fill }} />{r.name}
      </td>
      <td className={h.sh} {...tipAttrs(`${plural(r.blocks, "block")}, ${r.share} of the epoch's blocks`)}>
        <span className={h.share}>
          <span className={`${h.bar} ${hatched ? p.hatch : ""}`} style={{ width: `${Math.max(1, r.width * 60)}px`, backgroundColor: fill }} />
          <span className={p.pc}>{r.share}</span><span className={`${h.dim} ${p.cnt}`}>{plural(r.blocks, "block")}</span>
        </span>
      </td>
      {r.kind === "producer" ? (
        <>
          <td className={`${h.feeds} ${p.feeds}`}>
            {r.feeds.length === 0 ? <InfoTip text={NO_FEED_HINT} className={h.dim}>—</InfoTip> : r.feeds.join(", ")}
          </td>
          <td className={`${h.fee} ${p.pays}`}>{r.pays.join(", ") || "—"}</td>
        </>
      ) : r.kind === "uncollected" ? (
        <>
          <td className={`${h.feeds} ${p.feeds} ${p.uncollectedText}`} {...tipAttrs(uncollectedTip)}>
            not on our feeds{sinceHeight !== null ? ` · since block ${fmt(sinceHeight)}` : ""}
          </td>
          <td className={`${h.fee} ${p.pays}`} {...tipAttrs(uncollectedTip)}>{r.name}</td>
        </>
      ) : r.kind === "miner" ? (
        <td className={`${h.feeds} ${p.feeds}`} colSpan={2}>
          <details className={p.more}>
            <summary>{r.via.length ? `mined through ${r.via.join(", ")}` : "template creators"}</summary>
            <p>{r.creators || "none named"}</p>
          </details>
        </td>
      ) : (
        <td className={`${h.feeds} ${p.feeds} ${p.pays}`} colSpan={2} {...tipAttrs(OTHER_TEXT[r.name])}>{r.others ?? ""}</td>
      )}
    </tr>
  );
}

export function EpochCard({ col, prev, next, bands, onPick }: {
  col: EpochColumn; prev: EpochColumn | undefined; next: EpochColumn | undefined; bands: ReadonlySet<string>;
  onPick: (first: number) => void;
}) {
  const bandColours = useMemo(() => epochBandColours(col, bands), [col, bands]);
  const d = useMemo(() => epochDetail(col, bandColours), [col, bandColours]);
  const c = useMemo(() => coalition({
    tot: col.blocks, groups: col.groups, proven: col.proven, tiebreak: col.tiebreak, by_name: col.by_name, partial_pairs: col.partial_pairs,
  }), [col]);
  const unplaced = c.notCollected + c.unidentified + c.several;
  const step = (to: EpochColumn | undefined, label: string, glyph: string) => (
    <button type="button" className={p.step} disabled={!to} onClick={() => to && onPick(to.first)} aria-label={label} title={label}>{glyph}</button>
  );
  return (
    <section className={`${h.card} ${h.tableCard}`} aria-label="One epoch's template providers">
      <div className={h.cardHead}>
        <h2><InfoTip text={epochDates(col.title)}>Epoch {epochNo(col)} · {epochHeights(col).replace(/^blocks /, "")}</InfoTip></h2>
        <span className={p.steps}>{step(prev, "The epoch before", "‹")}{step(next, "The next epoch", "›")}</span>
      </div>
      <p className={p.summary}>
        <InfoTip text={thresholdTip(c, c.k50, "50%")}>{needText(c.k50)}</InfoTip>
        {" "}for &gt;½{c.k50.k !== null ? ` (${pct(c.k50.top, c.tot)})` : ""} ·{" "}
        <InfoTip text={thresholdTip(c, c.k33, "33.3%")}>{countText(c.k33)}</InfoTip>
        {" "}for &gt;⅓{c.k33.k !== null ? ` (${pct(c.k33.top, c.tot)})` : ""}
        {c.proven !== null && (
          <>
            {" "}·{" "}
            <InfoTip text={coverageTip(c)}>{pct(c.proven, c.tot)} proven</InfoTip>
          </>
        )}
        {" "}·{" "}
        <InfoTip text={unplacedTip(c)}>
          unplaced {pct(unplaced, c.tot)}
        </InfoTip>
      </p>
      <table className={`${h.tbl} ${p.tbl}`}>
        <thead>
          <tr>
            <th>template provider</th><th>blocks</th><th>feeds it serves</th><th>pools its templates pay</th>
          </tr>
        </thead>
        <tbody>
          {d.rows.map(r => {
            const rawSince = r.kind === "uncollected" ? col.uncollected_since?.[r.name] : undefined;
            const sinceHeight = typeof rawSince === "number" && Number.isFinite(rawSince) ? rawSince : null;
            return <Row key={r.key} r={r} fill={rowFill(r, bands)} sinceHeight={sinceHeight} />;
          })}
        </tbody>
      </table>
    </section>
  );
}

/** first: the epoch a link opens (/providers/<height>, read on the server); null opens the default (lib/providersPage.ts). */
export default function ProvidersPage({ first = null }: { first?: number | null }) {
  const { data, missing, error } = useTemplateProviders();
  const [picked, setPicked] = useState<number | null>(first);
  const cols = useMemo(() => (data ? epochColumns(data) : []), [data]);
  const chart = useMemo(() => (data ? providerChart(data.columns) : null), [data]);
  const bands = useMemo(() => new Set(chart?.bands ?? []), [chart]);
  const pickedCol = picked !== null ? cols.find(c => c.first === picked) ?? null : null;
  const shown = pickedCol ?? defaultEpoch(cols);
  const at = shown ? cols.indexOf(shown) : -1;
  const note = data && picked !== null && !pickedCol && cols.length ? `No transaction sets are counted for the epoch at ${fmt(picked)}.` : null;
  const { ref: boxRef, w: boxW, h: boxH } = useBox<HTMLDivElement>();

  // keep the address on what's shown, so it can be shared (history.replaceState, which Next.js keeps in step)
  useEffect(() => {
    if (!data || (picked !== null && !pickedCol)) return;
    const next = picked !== null ? epochPath(picked) : "/providers";
    if (window.location.pathname + window.location.search !== next) window.history.replaceState(null, "", next);
  }, [data, picked, pickedCol]);

  // the arrow keys step through the epochs, as ‹ › do
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || at < 0) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const to = e.key === "ArrowLeft" ? cols[at - 1] : e.key === "ArrowRight" ? cols[at + 1] : undefined;
      if (!to) return;
      e.preventDefault();
      setPicked(to.first);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cols, at]);

  const header = (
    <header className={f.head}>
      <div>
        <h1>Template providers</h1>
        <div className={f.meta}>
          {cols.length > 0 && <span>{plural(cols.length, "epoch")} since {fmt(cols[0].first)}</span>}
          <InfoTip text="A provider is modelled from the templates of the pools we collect; blocks of other pools can't be placed.">only pools we collect</InfoTip>
          <a href={METHODOLOGY} target="_blank" rel="noreferrer">methodology</a>
        </div>
      </div>
    </header>
  );

  const ready = !!data && !!chart && !!shown && cols.length > 0;
  const chartMeasured = !chart || chart.columns.length === 0 || (boxW >= PROVIDERS_CHART_MIN_W && boxH >= PROVIDERS_CHART_MIN_H);
  const providersSettled = (ready && chartMeasured) || missing || (error !== null && !data) || (data !== null && !ready);
  usePerfGate("providers-page", providersSettled, { page: true });
  let msg: string | null = null;
  if (error && !data) msg = error;
  else if (missing || (data && !ready)) msg = "No transaction sets are counted on this deployment yet, so there are no template providers to show.";
  else if (!ready) msg = "Loading…";

  return (
    <main className={`${h.page} ${f.page} font-ui text-sw-text`}>
      {header}
      {msg !== null ? <section className={h.card}><p className={h.note}>{msg}</p></section> : (
        <>
          <section className={`${h.card} ${p.chartCard}`} aria-label="Block share by epoch">
            <div className={p.chartBox} ref={boxRef}>
              <ProvidersChart chart={chart!} w={boxW} h={boxH} selected={shown!.first} onPick={setPicked} />
            </div>
            {note && <p className={h.note}>{note}</p>}
          </section>
          <EpochCard col={shown!} prev={cols[at - 1]} next={cols[at + 1]} bands={bands} onPick={setPicked} />
        </>
      )}
    </main>
  );
}
