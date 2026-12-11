"use client";

import React, { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTemplateProviders } from "@/visuals/framework/data";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { coalition, countText, type Coalition } from "@/lib/cooperate";
import { GREY } from "@/lib/templateProviders";
import {
  MINER_LABEL, OTHERS_LABEL, UNCOLLECTED_LABEL, UNPLACED_LABEL, chartLegend, columnSegments, defaultEpoch, epochColumns,
  epochDates, epochDetail, epochHeights, epochPath, lastFullEpoch, pct, plural, poolColours,
  type EpochColumn, type LegendItem, type PoolColours, type ProviderRow, type Segment,
} from "@/lib/providersPage";
import s from "./LiveTable.module.css";
import f from "./ForksPage.module.css";
import p from "./ProvidersPage.module.css";

// The redesign's Template providers page (#467; mockup docs/design/redesign, Template providers), shown instead of
// today's page with ENABLE_REDESIGN on (app/providers/ProvidersSwitch.tsx):
//
//   the chart       block share per template provider, one stacked column per difficulty epoch over all counted
//                   history (one read of about 0.2 MB, so no range to choose), the providers needed for 50% above each
//                   column (lib/cooperate.ts, as on Home), a readout on hover or tap
//   one epoch       its providers: blocks, the feeds each serves, the pools its templates pay
//
// Data only through visuals/framework/data.ts (useTemplateProviders); the bands, rows and words are lib/providersPage.ts's,
// so the page says what today's page and its link previews say (docs/methodology.md, "Template providers").

const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#template-providers";
const EPOCH = 2016;
const fmt = (n: number) => n.toLocaleString("en-US");
const epochNo = (c: EpochColumn) => Math.floor(c.first / EPOCH);

type Epoch = { col: EpochColumn; segs: Segment[]; c: Coalition };

const coalitionOf = (col: EpochColumn) => coalition({ tot: col.blocks, groups: col.groups });

/** The count's words: "3 providers", "2–3 providers". */
const needText = (c: Coalition) => `${countText(c)} provider${c.k === 1 && c.lo === c.hi ? "" : "s"}`;

/** What the blocks we can't place do to the count (as the Home card says it). */
function rangeNote(c: Coalition): string {
  if (c.k === null) return "";
  return c.lo === c.hi
    ? "The blocks we can't place don't change it, wherever they belong."
    : `The blocks we can't place could make it ${c.lo} (all with the largest) to ${c.hi} (each its own provider).`;
}

// --- marks --------------------------------------------------------------------------------------------------------------
/** A band's fill and outline: a provider in its colour, the smaller ones grey, a pool whose templates we didn't collect
 *  outlined in its colour, the blocks we can't place in a neutral. Solid marks only. */
function paint(kind: Segment["kind"] | LegendItem["kind"] | ProviderRow["kind"], colour: string): { fill: string; stroke?: string; fillOpacity?: number } {
  switch (kind) {
    case "uncollected": return { fill: colour, fillOpacity: 0.22, stroke: colour };
    case "unplaced": case "other": return { fill: "var(--pv-unplaced)" };
    case "others": return { fill: GREY };
    default: return { fill: colour };
  }
}

function Swatch({ kind, colour }: { kind: Segment["kind"] | ProviderRow["kind"]; colour: string }) {
  const m = paint(kind, colour);
  return (
    <svg width={12} height={12} className={p.swatch} aria-hidden>
      <rect x={0.75} y={0.75} width={10.5} height={10.5} fill={m.fill} fillOpacity={m.fillOpacity ?? 1}
        stroke={m.stroke} strokeWidth={m.stroke ? 1.5 : 0} />
    </svg>
  );
}

/** A band's name in one column: its group's own label when it is one group, else the legend's. */
function segName(sg: Segment, names: ReadonlyMap<string, string>): string {
  switch (sg.kind) {
    case "others": return `${OTHERS_LABEL} (${sg.groups.length} together)`;
    case "miner": return MINER_LABEL;
    case "uncollected": return `${sg.pool}, ${UNCOLLECTED_LABEL}`;
    case "unplaced": return UNPLACED_LABEL;
    default: return sg.groups.length === 1 ? sg.groups[0].name : names.get(sg.key) ?? sg.groups[0].name;
  }
}

// --- the chart ----------------------------------------------------------------------------------------------------------
const H = 240, TOP = 24, BOT = 24, LEFT = 38, CH = 6.6;

function EpochChart({ eps, legend, selected, onPick }: { eps: Epoch[]; legend: LegendItem[]; selected: number; onPick: (first: number) => void }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(900);
  const [hover, setHover] = useState<{ i: number; seg: Segment | null } | null>(null);
  const names = useMemo(() => new Map(legend.map(l => [l.key, l.name])), [legend]);
  const n = eps.length;
  const gap = n > 40 ? 2 : n > 16 ? 3 : 6;
  const W = Math.max(120, width - LEFT - 4);
  const cw = n ? Math.max(2, (W - gap * (n - 1)) / n) : 0;
  const X = (i: number) => LEFT + i * (cw + gap);
  const Y = (v: number) => TOP + H * (1 - v);
  const sel = eps.findIndex(e => e.col.first === selected);

  // the count above a column where it fits: the selected one first, then any whose count changed, then the rest
  const counts = useMemo(() => {
    const order = [sel, ...eps.map((_, i) => i).filter(i => i !== sel && (i === 0 || countText(eps[i].c) !== countText(eps[i - 1].c))),
      ...eps.map((_, i) => i)].filter(i => i >= 0);
    const taken: [number, number][] = [];
    const out = new Set<number>();
    for (const i of order) {
      if (out.has(i)) continue;
      const w = countText(eps[i].c).length * CH, mid = X(i) + cw / 2, a = mid - w / 2 - 2, b = mid + w / 2 + 2;
      if (taken.some(([x, y]) => a < y && b > x)) continue;
      taken.push([a, b]);
      out.add(i);
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eps, sel, cw, gap]);

  // epoch labels under the axis (first heights), spaced so they don't touch; the current epoch says "so far"
  const every = Math.max(1, Math.ceil((7 * CH + 12) / (cw + gap)));
  const soFar = n > 0 && !eps[n - 1].col.complete;
  const ticks = eps.map((e, i) => i).filter(i => eps[i].col.complete && (n - 1 - i) % every === 0 && X(i) + cw / 2 - 3.5 * CH > 0
    && (!soFar || X(i) + cw / 2 + 3.5 * CH + 8 < X(n - 1) + cw - 6 * CH));

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - b.left, y = e.clientY - b.top;
    const i = Math.floor((x - LEFT + gap / 2) / (cw + gap));
    if (i < 0 || i >= n || y < 0 || y > TOP + H + 4) { setHover(null); return; }
    const ep = eps[i];
    const v = 1 - (y - TOP) / H;
    let acc = 0, seg: Segment | null = null;
    for (const sg of ep.segs) {
      const fr = ep.col.blocks ? sg.n / ep.col.blocks : 0;
      if (v >= acc && v <= acc + fr) { seg = sg; break; }
      acc += fr;
    }
    setHover({ i, seg });
  };

  const readout = (() => {
    if (!hover) return "Hover or tap a column for its blocks; pick one to list its providers below.";
    const { col, c } = eps[hover.i];
    const head = `Epoch ${epochNo(col)} · ${epochHeights(col)}${col.complete ? "" : ` (${fmt(col.blocks)} of 2,016)`} · ${needText(c)} for 50% (inferred)`;
    if (!hover.seg) return head;
    return `${head} · ${segName(hover.seg, names)}: ${plural(hover.seg.n, "block")}, ${pct(hover.seg.n, col.blocks)}`;
  })();

  return (
    <div ref={ref}>
      <svg width={width} height={TOP + H + BOT} className={p.chart} role="img" onPointerMove={onMove} onPointerDown={onMove}
        onPointerLeave={() => setHover(null)}
        aria-label="Block share per template provider, one column per difficulty epoch; the number above a column is the providers needed for 50%">
        {[0, 1].map(v => <line key={v} x1={LEFT} x2={LEFT + W} y1={Y(v)} y2={Y(v)} className={p.grid} />)}
        {[[0, "0"], [0.5, "50%"], [1, "100%"]].map(([v, t]) => (
          <text key={t} x={LEFT - 6} y={Y(v as number) + 4} textAnchor="end" className={v === 0.5 ? p.half : p.tick}>{t}</text>
        ))}
        {eps.map(({ col, segs }, i) => {
          let acc = 0;
          const x = X(i);
          return (
            <g key={col.first} className={p.col} opacity={col.complete ? 1 : 0.62} onClick={() => onPick(col.first)}>
              <title>{`Epoch ${epochNo(col)} · ${epochHeights(col)}`}</title>
              <rect x={x - gap / 2} y={TOP} width={cw + gap} height={H} fill="transparent" />
              {segs.map(sg => {
                const fr = col.blocks ? sg.n / col.blocks : 0;
                const ya = Y(acc + fr), yb = Y(acc);
                acc += fr;
                const m = paint(sg.kind, sg.colour);
                const ht = Math.max(0, yb - ya - (cw > 6 ? 1 : 0));
                return m.stroke
                  ? <rect key={sg.key} x={x + 0.5} y={ya + 0.5} width={Math.max(0, cw - 1)} height={Math.max(0, ht - 1)} fill={m.fill} fillOpacity={m.fillOpacity} stroke={m.stroke} strokeWidth={1} />
                  : <rect key={sg.key} x={x} y={ya} width={cw} height={ht} fill={m.fill} />;
              })}
            </g>
          );
        })}
        {n > 0 && !eps[n - 1].col.complete && (
          <rect x={X(n - 1) - 1.5} y={TOP - 1.5} width={cw + 3} height={H + 3} fill="none" stroke="var(--sw-muted)" strokeDasharray="3 3" pointerEvents="none" />
        )}
        {hover && hover.i !== sel && (
          <rect x={X(hover.i) - 1.5} y={TOP - 1.5} width={cw + 3} height={H + 3} fill="none" stroke="var(--sw-muted)" pointerEvents="none" />
        )}
        {sel >= 0 && (
          <>
            <rect x={X(sel) - 2} y={TOP - 2} width={cw + 4} height={H + 4} fill="none" stroke="var(--sw-text)" strokeWidth={1.5} pointerEvents="none" />
            <path d={`M${X(sel) + cw / 2 - 5} ${TOP + H + 11}h10l-5 -6z`} fill="var(--sw-text)" pointerEvents="none" />
          </>
        )}
        <line x1={LEFT} x2={LEFT + W} y1={Y(0.5)} y2={Y(0.5)} stroke="var(--sw-warn)" strokeWidth={1.2} strokeDasharray="4 3" pointerEvents="none" />
        {[...counts].map(i => {
          const changed = i > 0 && countText(eps[i].c) !== countText(eps[i - 1].c);
          return (
            <text key={i} x={X(i) + cw / 2} y={TOP - 8} textAnchor="middle" pointerEvents="none"
              className={i === sel ? p.countSel : changed ? p.countChanged : p.count}>{countText(eps[i].c)}</text>
          );
        })}
        {ticks.map(i => (
          <text key={i} x={X(i) + cw / 2} y={TOP + H + 20} textAnchor="middle" className={p.tick}>{fmt(eps[i].col.first)}</text>
        ))}
        {n > 0 && !eps[n - 1].col.complete && (
          <text x={X(n - 1) + cw} y={TOP + H + 20} textAnchor="end" className={p.tick}>so far</text>
        )}
      </svg>
      <div className={f.readout} role="status">{readout}</div>
    </div>
  );
}

// --- one epoch ----------------------------------------------------------------------------------------------------------
const PROVIDER_HINT = "Modelled from identical transaction sets. The name is a label (the pool with the most blocks), not who runs it.";
const UNCOLLECTED_HINT = "None of our feeds' templates paid this pool in this epoch, so its template provider is unknown.";
const NO_FEED_HINT = "No feed is listed here: a feed is listed under the provider of its largest part in the epoch.";
const OTHER_TEXT: Record<string, string> = {
  "not on our feeds": "pools we didn't collect templates from",
  unidentified: "no pool identified in the coinbase",
};

function Row({ r }: { r: ProviderRow }) {
  const m = paint(r.kind, r.colour);
  return (
    <div role="row" className={p.row}>
      <div role="cell" className={p.name} title={r.kind === "producer" ? PROVIDER_HINT : r.kind === "uncollected" ? UNCOLLECTED_HINT : undefined}>
        <Swatch kind={r.kind} colour={r.colour} /><span>{r.name}</span>
      </div>
      <div role="cell" className={p.blocks}>
        <span className={p.share}>{r.share}</span> <span className={p.dim}>{plural(r.blocks, "block")}</span>
        <svg className={p.bar} width="100%" height={5} aria-hidden>
          <rect x={0} y={0} width={`${Math.max(1, r.width * 100)}%`} height={5} fill={m.fill} fillOpacity={m.fillOpacity ?? 1} />
        </svg>
      </div>
      {r.kind === "producer" ? (
        <>
          <div role="cell" className={p.feeds}>
            <span className={p.label}>serves</span>
            {r.feeds.length === 0 ? <span className={p.dim} title={NO_FEED_HINT}>—</span> : (
              <span className={r.feeds.length > 1 ? p.feedBox : undefined}
                title={r.feeds.length > 1 ? `One template provider serves these feeds: ${r.feeds.join(", ")}` : undefined}>
                {r.feeds.join(", ")}
              </span>
            )}
          </div>
          <div role="cell" className={p.pays}>
            <span className={p.label}>pays</span>
            <span>{r.pays.join(", ") || "—"}</span>
          </div>
        </>
      ) : r.kind === "miner" ? (
        <div role="cell" className={p.wide}>
          <details>
            <summary>the miner chose the transactions{r.via.length ? ` · mined through ${r.via.join(", ")}` : ""}</summary>
            <p>Template creators, by blocks: {r.creators || "none named"}</p>
          </details>
        </div>
      ) : r.kind === "uncollected" ? (
        <div role="cell" className={p.wide} title={UNCOLLECTED_HINT}>templates not collected · its template provider is unknown</div>
      ) : (
        <div role="cell" className={p.wide}>{OTHER_TEXT[r.name] ?? ""}{r.others ? `: ${r.others}` : ""}</div>
      )}
    </div>
  );
}

function EpochDetail({ ep, eps, colours, isLastFull, onPick }: {
  ep: Epoch; eps: Epoch[]; colours: PoolColours; isLastFull: boolean; onPick: (first: number) => void;
}) {
  const { col, c } = ep;
  const d = useMemo(() => epochDetail(col, colours), [col, colours]);
  const i = eps.indexOf(ep);
  const step = (to: Epoch | undefined, label: string, Icon: typeof ChevronLeft) => (
    <button type="button" className={s.btn} disabled={!to} onClick={() => to && onPick(to.col.first)} aria-label={label} title={label}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
  return (
    <section className={`${s.card} ${p.detail}`} aria-label="One epoch's template providers">
      <div className={p.dhead}>
        <span className={p.steps}>{step(eps[i - 1], "The epoch before", ChevronLeft)}{step(eps[i + 1], "The next epoch", ChevronRight)}</span>
        <h2 title={epochDates(col.title)}>Epoch {epochNo(col)} · {epochHeights(col)}</h2>
        <span className={`${s.sub} ${p.wrap}`}>
          {col.complete ? (isLastFull ? "last full epoch" : "") : `${fmt(col.blocks)} of 2,016 blocks`}
        </span>
      </div>
      <p className={p.summary}>
        {plural(d.providers, "template provider")} with blocks · {plural(d.feeds, "feed")} ·{" "}
        {d.shared === 0 ? "none serves more than one feed" : `${fmt(d.shared)} ${d.shared === 1 ? "serves" : "serve"} more than one feed`} ·{" "}
        <b title={rangeNote(c)}>{needText(c)}</b> for 50%{c.k !== null ? ` (${pct(c.top, c.tot)})` : ""}{" "}·{" "}
        <span title="Blocks whose template provider we can't see: pools none of our feeds pay, and unidentified pools.">
          can&apos;t place {pct(c.notCollected + c.unidentified, c.tot)}
        </span>
      </p>
      <div role="table" className={p.table}>
        <div role="row" className={`${p.row} ${p.headRow}`}>
          <span role="columnheader">template provider</span><span role="columnheader">blocks</span>
          <span role="columnheader">feeds it serves</span><span role="columnheader">pools its templates pay</span>
        </div>
        {d.rows.map(r => <Row key={r.key} r={r} />)}
      </div>
    </section>
  );
}

// --- the page -----------------------------------------------------------------------------------------------------------
/** first: the epoch a link opens (/providers/<height>, read on the server); null opens the default (lib/providersPage.ts). */
export default function ProvidersPage({ first = null }: { first?: number | null }) {
  const { data, missing, error } = useTemplateProviders();
  const [picked, setPicked] = useState<number | null>(first);
  const cols = useMemo(() => (data ? epochColumns(data) : []), [data]);
  const colours = useMemo(() => poolColours(data?.legend ?? []), [data]);
  const eps = useMemo(() => cols.map((col): Epoch => ({ col, segs: columnSegments(col, colours), c: coalitionOf(col) })), [cols, colours]);
  const legend = useMemo(() => (data ? chartLegend(cols, data.legend) : []), [cols, data]);
  const lastFull = useMemo(() => lastFullEpoch(cols), [cols]);
  const pickedEp = picked !== null ? eps.find(e => e.col.first === picked) ?? null : null;
  const fallback = useMemo(() => defaultEpoch(cols), [cols]);
  const shown = pickedEp ?? eps.find(e => e.col === fallback) ?? null;
  const note = data && picked !== null && !pickedEp && cols.length ? `No transaction sets are counted for the epoch at ${fmt(picked)}.` : null;

  // keep the address on what's shown, so it can be shared (history.replaceState, which Next.js keeps in step)
  useEffect(() => {
    if (!data || (picked !== null && !pickedEp)) return;
    const next = picked !== null ? epochPath(picked) : "/providers";
    if (window.location.pathname + window.location.search !== next) window.history.replaceState(null, "", next);
  }, [data, picked, pickedEp]);

  const header = (
    <header className={f.head}>
      <div>
        <h1>Template providers{cols.length > 0 && <span className={f.count}>{plural(cols.length, "epoch")}</span>}</h1>
        <div className={f.meta}>
          <span>Block share per template provider, by difficulty epoch</span>
          {data?.from_height != null && data.tip_height != null && <span>all counted history · {fmt(data.from_height)}–{fmt(data.tip_height)}</span>}
          <span title={PROVIDER_HINT}>inferred from identical transaction sets</span>
          <a href={METHODOLOGY} target="_blank" rel="noreferrer">methodology</a>
        </div>
      </div>
    </header>
  );

  let body: React.ReactNode;
  if (error && !data) body = <section className={s.card}><p className={`${f.msg} ${p.pad}`}>{error}</p></section>;
  else if (missing || (data && (!cols.length || !shown))) {
    body = <section className={s.card}><p className={`${f.msg} ${p.pad}`}>No transaction sets are counted on this deployment yet, so there are no template providers to show.</p></section>;
  } else if (!data || !shown) body = <section className={s.card}><p className={`${f.msg} ${p.pad}`}>Loading…</p></section>;
  else body = (
    <>
      <section className={`${s.card} ${p.chartCard}`} aria-label="Block share by epoch">
        <div className={s.chead}>
          <div className={s.title}><h2>Block share by epoch</h2><span className={`${s.sub} ${p.wrap}`}>one column per 2,016 blocks · number = providers needed for 50%</span></div>
        </div>
        <ul className={p.legend}>
          {legend.map(l => <li key={l.key}><Swatch kind={l.kind} colour={l.colour} />{l.name}</li>)}
          <li><svg width={16} height={6} aria-hidden><line x1={0} x2={16} y1={3} y2={3} stroke="var(--sw-warn)" strokeWidth={1.5} strokeDasharray="3 2" /></svg>50%</li>
        </ul>
        <div className={p.chartBox}>
          <EpochChart eps={eps} legend={legend} selected={shown.col.first} onPick={setPicked} />
        </div>
        {note && <p className={`${f.fact} ${p.pad}`}>{note}</p>}
      </section>
      <EpochDetail ep={shown} eps={eps} colours={colours} isLastFull={shown.col === lastFull} onPick={setPicked} />
      <ul className={p.notes}>
        <li>Modelled, per epoch: feeds share a template provider when at least 80% of the smaller one&apos;s transaction sets are identical. Why they match isn&apos;t shown.</li>
        <li>A provider&apos;s name is a label: the pool with the most blocks among those its templates pay. It doesn&apos;t say who runs it.</li>
        <li>Blocks count for the provider whose feeds&apos; templates pay the block&apos;s pool, not by the block&apos;s own transactions, so the count for 50% is inferred. A range (2–3) is what the blocks we can&apos;t place could make it.</li>
        <li>A feed alone under a provider shares it with no other feed we collect. A feed we don&apos;t collect could.</li>
        <li>An outlined band is a pool whose templates we didn&apos;t collect that epoch: its provider is unknown. A provider with no block in the epoch isn&apos;t listed.</li>
        {data.from_height !== null && <li>Transaction sets are counted from block {fmt(data.from_height)}.</li>}
      </ul>
    </>
  );

  return (
    <main className={`${s.page} ${p.page}`}>
      {header}
      {body}
    </main>
  );
}
