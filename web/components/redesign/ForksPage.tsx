"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { raceRows, type RaceRow } from "@/lib/forkRaces";
import { pagePath } from "@/lib/forksPath";
import { wentBack } from "@/lib/forkStatus";
import { AXIS_MIN_MS, logAxis, logGrid, shortSpan } from "@/lib/blockPage";
import {
  GROUPS, GROUP_LABEL, KIND_LABEL, evidence, invalidPays, fmtDuration, groupOf, hasInvalidCoinbase, isRecorded, laneRuns, onFork,
  overviewDomain, overviewPools, roleLabel, roleTitle, rowPools, runAt, segments,
  type ForkEpisode, type ForkGroup, type ParentRole, type Run,
} from "@/lib/forksPage";
import {
  useForkLanes, useForkProviders, useForkTemplates, useForksSummary,
  type ForkLanesData, type ForkTemplate, type ForksRange,
} from "@/visuals/framework/data";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import s from "./LiveTable.module.css";
import f from "./ForksPage.module.css";

// The redesign's Forks page (#462; mockup docs/design/redesign, Forks), shown instead of today's page with
// ENABLE_REDESIGN on (app/forks/ForksSwitch.tsx): the range's episodes as one mark per pool, the episode list joined to
// the selected episode's details (which pools moved from which parent to which, each pool's work over time, why it
// has its kind, its templates). Data only through visuals/framework/data.ts; the kinds and statuses are the server's
// (docs/methodology.md, "Forks").

type Row = RaceRow<ForkEpisode>;

const fmt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, w: string) => `${fmt(n)} ${w}${n === 1 ? "" : "s"}`;
const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#forks";
const EPOCH = 2016;
const RANGES: ForksRange[] = ["6e", "26e", "all"];
const DEFAULT_RANGE: ForksRange = "6e";
const LEGACY_RANGES: Record<string, ForksRange> = { "90d": "6e", "1y": "26e" };
const RANGE_LABEL: Record<ForksRange, string> = { "6e": "12,096 blocks", "26e": "52,416 blocks", all: "All" };
/** Side by side from this width; below it the details open under their row. */
const SIDE_MIN_PX = 1120;
const LIST_FIRST = 12;
const TEMPLATE_PAGE = 200;

const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const utc = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
/** A gridline's label: ms below a second, then seconds (minutes would read 1.7, 3.3, 8.3 on a 1-2-5 grid). */
const axisLabel = (ms: number) => (ms < 1000 ? `${ms} ms` : `${fmt(ms / 1000)} s`);
const heightsText = (r: Row) => `${fmt(r.heights[0])}${r.heights.length > 1 ? `–${fmt(r.heights[r.heights.length - 1])}` : ""}`;

// ---------------------------------------------------------------------------------------------------------------------
// Marks: one shape per kind, so the kind reads without colour too

const GROUP_COLOR: Record<ForkGroup, string> = {
  stale: "var(--fk-race)", bitcoin_block: "var(--fk-unrec)", never_appeared: "var(--fk-never)",
  other_chain: "var(--fk-other)", invalid: "var(--fk-bad)", undetermined: "var(--fk-undet)",
};
const ROLE_COLOR: Record<ParentRole, string> = {
  previous: "var(--fk-prev)", canonical: "var(--fk-act)", stale: "var(--fk-race)", bitcoin_block: "var(--fk-unrec)",
  never_appeared: "var(--fk-never)", other_chain: "var(--fk-other)", invalid_parent: "var(--fk-bad)", undetermined: "var(--fk-undet)",
};

function Mark({ group, x, y, r }: { group: ForkGroup; x: number; y: number; r: number }) {
  const c = GROUP_COLOR[group];
  switch (group) {
    case "stale": return <circle cx={x} cy={y} r={r} fill={c} />;
    case "bitcoin_block": return <circle cx={x} cy={y} r={r - 1} fill="var(--sw-card)" stroke={c} strokeWidth={2} />;
    case "never_appeared": return <circle cx={x} cy={y} r={r - 1} fill="var(--sw-card)" stroke={c} strokeWidth={1.8} strokeDasharray="2 2" />;
    case "other_chain": return <rect x={x - r + 1} y={y - r + 1} width={2 * r - 2} height={2 * r - 2} fill={c} />;
    case "undetermined": return <rect x={x - r + 1.5} y={y - r + 1.5} width={2 * r - 3} height={2 * r - 3} fill="var(--sw-card)" stroke={c} strokeWidth={1.5} />;
    case "invalid": return <path d={`M${x - r + 1.5} ${y - r + 1.5}L${x + r - 1.5} ${y + r - 1.5}M${x + r - 1.5} ${y - r + 1.5}L${x - r + 1.5} ${y + r - 1.5}`} stroke={c} strokeWidth={2.2} />;
  }
}

function Swatch({ group, size = 12 }: { group: ForkGroup; size?: number }) {
  return (
    <svg width={size} height={size} className={f.swatch} aria-hidden>
      <Mark group={group} x={size / 2} y={size / 2} r={size / 2 - 0.5} />
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The overview: rows are pools, block height across, one mark per episode

function rowWords(r: Row): string {
  const pools = rowPools(r);
  const kinds = [...new Set(r.episodes.map(e => KIND_LABEL[e.kind]))].join(" + ");
  return `${heightsText(r)} · ${kinds}${hasInvalidCoinbase(r) && r.kind !== "invalid_coinbase" ? " · invalid coinbase" : ""} · ${plural(pools.length, "pool")} · ${fmtDuration(r.last_ms - r.first_ms)} · ${date(r.first_ms)}`;
}

function Overview({ rows, domain, selected, onPick }: {
  rows: Row[]; domain: [number, number]; selected: string | null; onPick: (key: string) => void;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(1000);
  const [hover, setHover] = useState<string | null>(null);
  const pools = useMemo(() => overviewPools(rows), [rows]);
  if (rows.length === 0) return <div ref={ref}><p className={f.msg}>No episodes of the chosen kinds in this range.</p></div>;
  const narrow = width < 640;
  const labW = narrow ? 92 : 132, top = 22, laneH = narrow ? 16 : 18, H = top + pools.length * laneH + 26;
  const x0 = labW, x1 = width - 10;
  const X = (h: number) => x0 + ((x1 - x0) * (h - domain[0])) / (domain[1] - domain[0]);
  const Y = (p: string) => top + pools.indexOf(p) * laneH + laneH / 2;
  // an epoch line each, labelled where there's room (every 1, 2, 5, 10… epochs)
  const e0 = Math.ceil(domain[0] / EPOCH), e1 = Math.floor(domain[1] / EPOCH);
  const span = Math.max(1, e1 - e0 + 1);
  const fits = Math.max(1, Math.floor((x1 - x0) / 70));
  const step = [1, 2, 5, 10, 20, 50, 100].find(k => span / k <= fits) ?? 200;
  const epochs: number[] = [];
  for (let e = e0; e <= e1; e++) epochs.push(e);
  const r = rows.length > 150 ? 3.5 : 5;
  const hovered = hover ? rows.find(x => x.key === hover) ?? null : null;
  const fit = (name: string) => { const n = Math.floor((labW - 6) / 7.3); return name.length <= n ? name : `${name.slice(0, n - 1)}…`; };
  return (
    <div ref={ref}>
      <svg width={width} height={H} className={f.chart} role="img" onPointerLeave={() => setHover(null)}
        aria-label={`Fork episodes in heights ${fmt(domain[0])} to ${fmt(domain[1])}: rows are pools, one mark per episode`}>
        {epochs.map(e => {
          const x = X(e * EPOCH), lab = e % step === 0 && x > x0 + 20 && x < x1 - 30;
          return (
            <g key={e}>
              <line x1={x} x2={x} y1={top - 4} y2={top + pools.length * laneH} className={lab ? f.gridMajor : f.gridMinor} />
              {lab && <text x={x} y={H - 8} textAnchor="middle" className={f.tick}>{fmt(e * EPOCH)}</text>}
            </g>
          );
        })}
        <line x1={x1} x2={x1} y1={top - 8} y2={top + pools.length * laneH} className={f.tipLine} />
        <text x={x1} y={top - 10} textAnchor="end" className={f.tipText}>tip {fmt(domain[1])}</text>
        {pools.map(p => (
          <g key={p}>
            <line x1={x0} x2={x1} y1={Y(p)} y2={Y(p)} className={f.lane} />
            <text x={0} y={Y(p) + 4} className={f.name}><title>{p}</title>{fit(p)}</text>
          </g>
        ))}
        {rows.map(row => {
          const x = X(row.position), ps = rowPools(row), ys = ps.map(Y), g = groupOf(row);
          const on = row.key === selected || row.key === hover;
          return (
            <g key={row.key} className={f.ep} onPointerEnter={() => setHover(row.key)} onClick={() => onPick(row.key)}
              role="button" tabIndex={-1} aria-label={rowWords(row)}>
              {ps.length > 1 && (
                <line x1={x} x2={x} y1={Math.min(...ys)} y2={Math.max(...ys)} stroke={GROUP_COLOR[g]}
                  strokeOpacity={on ? 0.9 : 0.3} strokeDasharray="2 3" />
              )}
              <rect x={x - r - 2} y={top} width={2 * r + 4} height={pools.length * laneH} fill="transparent" />
              {ps.map(p => (
                <g key={p}>
                  {on && <circle cx={x} cy={Y(p)} r={r + 3.5} fill="none" className={f.ring} />}
                  <Mark group={g} x={x} y={Y(p)} r={r} />
                </g>
              ))}
              {hasInvalidCoinbase(row) && g !== "invalid" && (
                <circle cx={x + r} cy={Math.min(...ys) - r} r={2.6} fill="var(--fk-bad)" stroke="var(--sw-card)" strokeWidth={1} />
              )}
            </g>
          );
        })}
      </svg>
      <div className={f.readout} role="status">{hovered ? rowWords(hovered) : "Hover or tap a mark for its episode; click to open it below."}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// One height of the selected episode: which pools moved, and each pool's work over time

interface HeightView { height: number; lanes: ForkLanesData; runs: { pool: string; runs: Run[] }[] }

function heightView(height: number, lanes: ForkLanesData): HeightView {
  return { height, lanes, runs: lanes.lanes.map(l => ({ pool: l.pool, runs: laneRuns(l, lanes.parents) })) };
}

/** Block arrivals at the height (our node's, or first work on a block it never had), ms after the first template. */
function arrivals(v: HeightView) {
  return v.lanes.blocks.flatMap(b => {
    const at = b.seen_ms ?? b.work_ms ?? null;
    if (at === null) return [];
    const next = b.height === v.height;
    const role: ParentRole = next ? "canonical" : b.best ? "canonical" : "stale";
    const label = next ? `${fmt(b.height)} seen` : `${b.best ? "" : "stale "}${fmt(b.height)}${b.seen_ms === null ? " first built on" : " seen"}`;
    const title = `${b.best ? "the active chain's" : "a stale"} block ${fmt(b.height)}${b.miner ? `, mined by ${b.miner}` : ""}: ${b.seen_ms !== null && !b.stale_only ? "reached our node" : b.seen_ms !== null ? "first recorded" : "first built on by our feeds"} at +${shortSpan(Math.max(0, at - v.lanes.from_ms))}`;
    return [{ ms: Math.max(0, at - v.lanes.from_ms), next, role, label, title, hash: b.hash }];
  });
}

function runWords(pool: string, r: Run, h: number): string {
  const what = r.invalid ? "invalid work" : r.empty ? "empty templates (no transactions)" : "templates with transactions";
  return `${pool}: ${what} on ${roleTitle(r.role, h)}, from +${shortSpan(r.from)} to +${shortSpan(r.to)} (${shortSpan(r.to - r.from)})`;
}

function Chevrons({ v, pools, X, providers }: {
  v: HeightView; pools: { pool: string; runs: Run[] }[]; X: (ms: number) => number; providers: string[][] | null;
}) {
  const groupOf = new Map<string, string[]>();
  for (const g of providers ?? []) for (const p of g) groupOf.set(p, g);
  return (
    <div className={f.chevs}>
      {pools.map(({ pool, runs }) => {
        const segs = segments(runs);
        const mates = (groupOf.get(pool) ?? []).filter(p => p !== pool);
        return (
          <div key={pool} className={f.chev}>
            <span className={f.chevName} title={mates.length ? `${pool} · same template provider as ${mates.join(", ")} in this epoch (inferred)` : pool}>{pool}</span>
            <div>
              {segs.map((g, i) => {
                const w = Math.max(1, X(g.to) - X(g.from));
                const onIt = g.role !== "canonical" && g.role !== "previous";
                return (
                  <b key={i} style={{ flexGrow: w, background: ROLE_COLOR[g.role] }}
                    className={`${f.seg} ${f[`ink_${g.role}`] ?? ""} ${g.invalid ? f.segBad : ""}`}
                    title={`${pool}: on ${roleTitle(g.role, v.height)} from +${shortSpan(g.from)} to +${shortSpan(g.to)}${g.invalid ? " · invalid work" : ""}${g.empty ? " · empty templates only" : ""}`}>
                    {roleLabel(g.role, v.height)}{onIt ? ` · ${shortSpan(g.to - g.from)}` : ""}
                  </b>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const LANE = 18;

function OverTime({ v, pools, axis }: { v: HeightView; pools: { pool: string; runs: Run[] }[]; axis: ReturnType<typeof logAxis> }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(760);
  const [hover, setHover] = useState<string | null>(null);
  const narrow = width < 560;
  const labW = narrow ? 84 : 120, top = 38, H = top + pools.length * LANE + 24;
  const x0 = labW, x1 = width - 8;
  const X = (ms: number) => x0 + (axis.x(ms) / 100) * (x1 - x0);
  const msAt = (px: number) => AXIS_MIN_MS * (axis.topMs / AXIS_MIN_MS) ** Math.min(1, Math.max(0, (px - x0) / (x1 - x0)));
  const grid = logGrid(axis.topMs);
  const marks = arrivals(v);
  const fit = (name: string) => { const n = Math.floor((labW - 6) / 7.3); return name.length <= n ? name : `${name.slice(0, n - 1)}…`; };
  // tick labels kept apart (majors first, then the rest where they fit), by their text's width
  const tickText = (ms: number) => (ms === AXIS_MIN_MS ? `≤ ${axisLabel(ms)}` : axisLabel(ms));
  const span = (ms: number): [number, number] => { const w = tickText(ms).length * 6.6 + 8; return [X(ms) - w / 2, X(ms) + w / 2]; };
  const labelled: number[] = [];
  for (const g of [...grid.filter(g => g.major), ...grid.filter(g => !g.major)]) {
    const [a, b] = span(g.ms);
    if (labelled.every(m => { const [c, d] = span(m); return b < c || a > d; })) labelled.push(g.ms);
  }
  // block labels in two lines above the chart; one that fits in neither keeps its line and hover only
  const placed = [...marks].sort((a, b) => a.ms - b.ms).map(m => {
    const x = X(m.ms), w = m.label.length * 6.6 + 8, end = x > x1 - w;
    return { m, x, end, from: end ? x - w : x, to: end ? x : x + w, line: -1 };
  });
  const used: [number, number][][] = [[], []];
  for (const p of [...placed.filter(p => p.m.next), ...placed.filter(p => !p.m.next)]) {
    const line = used.findIndex(u => u.every(([a, b]) => p.to < a || p.from > b));
    if (line >= 0) { p.line = line; used[line].push([p.from, p.to]); }
  }
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - b.left, py = e.clientY - b.top;
    const i = Math.floor((py - top) / LANE);
    if (px < x0 || i < 0 || i >= pools.length) { setHover(null); return; }
    const ms = px <= x0 + 1 ? 0 : msAt(px);
    const r = runAt(pools[i].runs, ms);
    setHover(r ? runWords(pools[i].pool, r, v.height) : `${pools[i].pool}: no template here (+${shortSpan(ms)})`);
  };
  return (
    <div ref={ref}>
      <svg width={width} height={H} className={f.chart} role="img" onPointerMove={onMove} onPointerLeave={() => setHover(null)}
        aria-label={`Each pool's templates at ${fmt(v.height)} over time, coloured by the parent they built on`}>
        {grid.map(g => <line key={g.ms} x1={X(g.ms)} x2={X(g.ms)} y1={top - 4} y2={top + pools.length * LANE} className={g.major ? f.gridMajor : f.gridMinor} />)}
        {labelled.map(ms => <text key={ms} x={X(ms)} y={H - 6} textAnchor="middle" className={f.tick}>{tickText(ms)}</text>)}
        {pools.map(({ pool, runs }, i) => {
          const y = top + i * LANE;
          return (
            <g key={pool}>
              <text x={0} y={y + LANE / 2 + 4} className={f.name}><title>{pool}</title>{fit(pool)}</text>
              {runs.map((r, j) => {
                const xa = X(r.from), xb = Math.max(xa + 1.5, X(r.to) - 0.5);
                const c = r.invalid ? "var(--fk-bad)" : ROLE_COLOR[r.role];
                return r.empty
                  ? <rect key={j} x={xa + 0.5} y={y + 4.5} width={Math.max(1, xb - xa - 1)} height={LANE - 9} fill={c} fillOpacity={0.22} stroke={c} strokeWidth={1} />
                  : <rect key={j} x={xa} y={y + 4} width={xb - xa} height={LANE - 8} fill={c} />;
              })}
            </g>
          );
        })}
        {placed.map(({ m, x, end, line }, i) => (
          <g key={m.hash + i}>
            <title>{m.title}</title>
            <line x1={x} x2={x} y1={line === 0 ? 14 : top - 6} y2={top + pools.length * LANE}
              stroke={m.next ? "var(--fk-next)" : ROLE_COLOR[m.role]} strokeWidth={m.next ? 1.5 : 1} strokeDasharray={m.next ? undefined : "3 3"} />
            {line >= 0 && (
              <text x={x + (end ? -4 : 4)} y={line === 0 ? 12 : 27} textAnchor={end ? "end" : "start"}
                className={m.next ? f.nextText : f.markText}>{m.label}</text>
            )}
          </g>
        ))}
      </svg>
      <div className={f.readout} role="status">{hover ?? "Time after the height's first template (log scale). Hover or tap a row for exact times."}</div>
    </div>
  );
}

function HeightSection({ v, all, providers, multi }: { v: HeightView; all: boolean; providers: string[][] | null; multi: boolean }) {
  const shown = all ? v.runs : v.runs.filter(l => onFork(l.runs));
  const max = Math.max(1000, ...v.runs.flatMap(l => l.runs.map(r => r.to)), ...arrivals(v).map(m => m.ms));
  const axis = logAxis(max);
  const back = wentBack(v.lanes);
  return (
    <div className={f.height}>
      {multi && <h4 className={f.atHeight}>at {fmt(v.height)}</h4>}
      <div className={f.sect}>
        <h3>Which pools moved, from which parent to which</h3>
        {shown.length ? <Chevrons v={v} pools={shown} X={ms => axis.x(ms)} providers={providers} /> : <p className={f.msg}>No pool built on another parent at this height.</p>}
      </div>
      <div className={f.sect}>
        <h3>Templates over time</h3>
        {shown.length > 0 && <OverTime v={v} pools={shown} axis={axis} />}
        {back && <p className={f.fact}>{fmt(back.back)} of {fmt(back.of)} pools on another parent went back to building on {fmt(v.height - 2)}.</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The episode's templates

const PARENT_WORD: Record<ForkTemplate["parent"], string> = { this: "this parent", best: "active chain", stale: "stale", other: "other" };

function TemplateLine({ t }: { t: ForkTemplate }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr className={s.r} onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <td className={s.mono} title={utc(t.received_at)}>{new Date(t.received_at).toISOString().slice(11, 23)}</td>
        <td>{t.pool_name} <span className={s.dim}>{t.connections.join("/")}</span></td>
        <td className={t.parent === "this" ? undefined : s.dim}>{PARENT_WORD[t.parent]}</td>
        <td className={`${s.mono} ${s.dim}`}>{t.nbits}</td>
      </tr>
      {open && (
        <tr className={f.tplOpen}>
          <td colSpan={4}>
            <dl>
              <dt>height</dt><dd>{fmt(t.height)}</dd>
              <dt>prev hash</dt><dd>{t.prev_hash}</dd>
              <dt>coinbase</dt><dd>{t.coinbase_tags || "—"}{t.auxpow ? " · AuxPoW" : ""}</dd>
              <dt>outputs</dt>
              <dd>
                {t.outputs.slice(0, 4).map((o, i) => (
                  <div key={i}>{(o.value / 1e8).toFixed(8)} → {o.address ?? (o.protocol ? `OP_RETURN ${o.protocol}` : `${o.script_hex.slice(0, 40)}…`)}</div>
                ))}
                {t.outputs.length > 4 && <div className={s.dim}>+{t.outputs.length - 4}</div>}
              </dd>
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}

function Templates({ e, range, many }: { e: ForkEpisode; range: ForksRange; many: boolean }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(TEMPLATE_PAGE);
  const t = useForkTemplates(e.parent, range, open);
  return (
    <details className={f.tpl} open={open} onToggle={ev => setOpen((ev.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span>Templates on {many ? `${KIND_LABEL[e.kind].toLowerCase()} …${e.parent.slice(-8)}` : "this parent"}</span>
        <span className={f.m}>{fmt(e.templates)}</span>
      </summary>
      {open && (
        <div className={f.tplBody}>
          {!t.templates && !t.error && <p className={f.msg}>Loading…</p>}
          {t.error && <p className={f.msg}>{t.error}</p>}
          {t.templates && (
            <>
              {t.clipped && <p className={f.fact}>The first 30 minutes of {fmtDuration(e.duration_ms)}.</p>}
              <div className={`${s.wrap} ${f.tplScroll}`}>
                <table className={s.tbl}>
                  <thead><tr><th>received (UTC)</th><th>pool</th><th>parent</th><th>nbits</th></tr></thead>
                  <tbody>{t.templates.slice(0, shown).map(x => <TemplateLine key={x.id} t={x} />)}</tbody>
                </table>
              </div>
              {(t.templates.length > shown || t.truncated) && (
                <button type="button" className={s.btn} onClick={() => setShown(n => n + TEMPLATE_PAGE)} disabled={t.templates.length <= shown}>
                  {t.templates.length > shown ? `more (${fmt(t.templates.length - shown)})` : "the list stops here"}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The selected episode

function Detail({ row, range, providers }: { row: Row; range: ForksRange; providers: string[][] | null }) {
  const timed = row.kind !== "other_chain";
  const lanes = useForkLanes(timed ? row.heights : null);
  const [all, setAll] = useState(false);
  const views = useMemo(() => row.heights.flatMap(h => {
    const l = lanes?.get(h);
    return l ? [heightView(h, l)] : [];
  }), [row.heights, lanes]);
  const g = groupOf(row);
  const recorded = row.episodes.every(e => isRecorded(e.kind));
  const pools = rowPools(row);
  const total = views[0]?.runs.length ?? null;
  const templates = row.episodes.reduce((n, e) => n + e.templates, 0);
  const longest = Math.max(...row.episodes.map(e => e.duration_ms));
  const miners = [...new Set(row.episodes.flatMap(e => (e.facts.stale_block?.miner ? [e.facts.stale_block.miner] : [])))];
  const roles = [...new Set(views.flatMap(v => v.runs.filter(l => all || onFork(l.runs)).flatMap(l => l.runs.map(r => r.role))))];
  const roleOrder: ParentRole[] = ["previous", "canonical", "stale", "bitcoin_block", "never_appeared", "other_chain", "invalid_parent", "undetermined"];
  const ic = hasInvalidCoinbase(row) && row.kind !== "invalid_coinbase";
  return (
    <div className={f.detail}>
      <div className={s.chead}>
        <div className={s.title}>
          <Swatch group={g} size={14} />
          <h2>{KIND_LABEL[row.kind as ForkEpisode["kind"]]} at {heightsText(row)}</h2>
          <span className={f.pill} title={recorded ? "A block or finding we hold" : "The parent isn't a block we hold: its kind is worked out from the templates and the chain (methodology)"}>
            {recorded ? "recorded" : "inferred"}
          </span>
          {ic && <span className={`${f.pill} ${f.pillBad}`}>invalid coinbase</span>}
        </div>
        <Link className={s.btn} href={`/height/${row.heights[0]}`}>Height {fmt(row.heights[0])}</Link>
      </div>
      <div className={`${s.stats} ${f.stats}`}>
        <div className={s.stat}>
          <div className={s.k}>pools on this parent</div>
          <div className={s.v}>{fmt(pools.length)}{total !== null && <small> of {fmt(total)}</small>}</div>
        </div>
        <div className={s.stat}><div className={s.k}>longest</div><div className={s.v}>{fmtDuration(longest)}</div></div>
        <div className={s.stat}><div className={s.k}>templates</div><div className={s.v}>{fmt(templates)}</div></div>
        {miners.length > 0 && <div className={s.stat}><div className={s.k}>stale block by</div><div className={s.v}>{miners.join(", ")}</div></div>}
      </div>
      <div className={f.why}>
        {row.episodes.map(e => <p key={e.parent}>{evidence(e)}</p>)}
        {ic && row.episodes.filter(e => e.invalid_coinbase && e.kind !== "invalid_coinbase").map(e => (
          <p key={`ic${e.parent}`} className={f.bad}>Invalid coinbase at {fmt(e.invalid_coinbase!.height)}: a coinbase pays more than the block can ({invalidPays(e)}).</p>
        ))}
        <a href={METHODOLOGY} target="_blank" rel="noreferrer">How the kinds are told apart</a>
      </div>
      {timed && (
        <>
          <div className={f.detailBar}>
            <div className={f.roles}>
              {roleOrder.filter(r => roles.includes(r)).map(r => (
                <span key={r}><i style={{ background: ROLE_COLOR[r] }} />{roleTitle(r, row.heights[0])}</span>
              ))}
              {roles.length > 0 && <span><i className={f.keyEmpty} />empty</span>}
              {roles.length > 0 && <span><i style={{ background: "var(--fk-bad)" }} />invalid</span>}
            </div>
            {total !== null && (
              <div className={s.seg} role="group" aria-label="Pools shown">
                <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>on another parent</button>
                <button type="button" aria-pressed={all} onClick={() => setAll(true)}>all {fmt(total)} pools</button>
              </div>
            )}
          </div>
          {!lanes && <p className={f.msg}>Loading the height&apos;s work…</p>}
          {lanes && views.length === 0 && <p className={f.msg}>This height&apos;s work isn&apos;t available.</p>}
          {views.map(v => <HeightSection key={v.height} v={v} all={all} providers={providers} multi={row.heights.length > 1} />)}
        </>
      )}
      <div className={f.tpls}>
        {row.episodes.map(e => <Templates key={e.parent} e={e} range={range} many={row.episodes.length > 1} />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The list

function ListRow({ row, open, onPick, rowRef }: { row: Row; open: boolean; onPick: () => void; rowRef?: (el: HTMLButtonElement | null) => void }) {
  const ic = hasInvalidCoinbase(row) && row.kind !== "invalid_coinbase";
  return (
    <button ref={rowRef} type="button" className={`${f.row} ${open ? f.rowOpen : ""}`} onClick={onPick} aria-expanded={open} data-row={row.key}>
      <span className={f.rowT}>
        <Swatch group={groupOf(row)} />
        <span>{KIND_LABEL[row.kind as ForkEpisode["kind"]]}</span>
        <span className={f.rowH}>{heightsText(row)}</span>
        {ic && <span className={`${f.pill} ${f.pillBad}`}>invalid coinbase</span>}
      </span>
      <span className={f.rowM}>{plural(rowPools(row).length, "pool")} · {fmtDuration(row.last_ms - row.first_ms)}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

/** initial: the episode a short link opens (resolved on the server) and the range it was found in. */
export default function ForksPage({ initial = null }: { initial?: { range: ForksRange; parent: string } | null }) {
  const initialRange = initial?.range ?? null, initialParent = initial?.parent ?? null;
  const [range, setRange] = useState<ForksRange>(initialRange ?? DEFAULT_RANGE);
  const { summary, loaded, load } = useForksSummary(range);
  const providerEpochs = useForkProviders();
  const [on, setOn] = useState<Set<ForkGroup>>(() => new Set(GROUPS.filter(g => g !== "other_chain")));
  const [picked, setPicked] = useState<string | null>(null);     // a row the viewer (or a link) chose
  const [listAll, setListAll] = useState(false);
  const [jump, setJump] = useState<{ key: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [wide, setWide] = useState(true);

  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${SIDE_MIN_PX}px)`);
    const upd = () => setWide(mq.matches);
    upd();
    mq.addEventListener("change", upd);
    return () => mq.removeEventListener("change", upd);
  }, []);

  // A short link's episode, else a link's ?range=… and an older link's ?parent=… (the server redirects those when it can).
  useEffect(() => {
    if (initialParent) { setJump({ key: initialParent }); return; }
    const q = new URLSearchParams(window.location.search);
    const asked = q.get("range") ?? "";
    const r = RANGES.find(x => x === (Object.hasOwn(LEGACY_RANGES, asked) ? LEGACY_RANGES[asked] : asked));
    if (r) setRange(r);
    const p = q.get("parent");
    if (p && /^[0-9a-f]{64}$/i.test(p)) setJump({ key: p.toLowerCase() });
  }, [initialParent]);

  const all = useMemo(() => summary?.episodes ?? [], [summary]);
  const rows = useMemo(() => [
    ...raceRows(all.filter(e => e.kind !== "other_chain")),
    ...raceRows(all.filter(e => e.kind === "other_chain")),
  ].sort((a, b) => b.position - a.position || b.first_ms - a.first_ms), [all]);
  const counts = useMemo(() => {
    const c: Partial<Record<ForkGroup, number>> = {};
    for (const r of rows) c[groupOf(r)] = (c[groupOf(r)] ?? 0) + 1;
    return c;
  }, [rows]);
  const shown = useMemo(() => rows.filter(r => on.has(groupOf(r))), [rows, on]);
  const rowOf = useCallback((k: string) => rows.find(r => r.key === k || r.episodes.some(e => e.parent === k)) ?? null, [rows]);

  // A jump: find the row, widening the range when this one doesn't have it.
  useEffect(() => {
    if (!jump || !summary?.episodes) return;
    const row = rowOf(jump.key);
    if (!row) {
      const next = RANGES[RANGES.indexOf(range) + 1];
      if (next) { load(next); setRange(next); } else { setNote("That episode isn't in the list."); setJump(null); }
      return;
    }
    setOn(s => (s.has(groupOf(row)) ? s : new Set(s).add(groupOf(row))));
    setPicked(row.key);
    setNote(null);
    setJump(null);
  }, [jump, summary, rowOf, range, load]);

  const selected = (picked && shown.find(r => r.key === picked)) || shown[0] || null;

  // The address follows what's shown (shareable) once the viewer picked a row: no navigation, no server render.
  useEffect(() => {
    if (!summary?.episodes || jump) return;
    const sel = picked ? rowOf(picked) : null;
    const next = sel ? pagePath(sel.episodes[0], all, range) : range === DEFAULT_RANGE ? "/forks" : `/forks?range=${range}`;
    if (window.location.pathname + window.location.search !== next) window.history.replaceState(null, "", next);
  }, [summary, picked, all, range, jump, rowOf]);

  const pick = useCallback((key: string) => { setPicked(key); }, []);
  const chooseRange = (r: ForksRange) => { if (r !== range) { setRange(r); setPicked(null); setListAll(false); } };
  const toggle = (g: ForkGroup) => setOn(s => { const n = new Set(s); if (n.has(g)) n.delete(g); else n.add(g); return n; });

  const listed = listAll ? shown : shown.slice(0, LIST_FIRST);
  const selIndex = selected ? shown.indexOf(selected) : -1;
  // the selected row is always in the list
  const listRows = selected && selIndex >= LIST_FIRST && !listAll ? [...listed, selected] : listed;
  const domain = summary ? overviewDomain(shown, summary.from_height, summary.tip_height) : null;
  const providers = selected && providerEpochs
    ? providerEpochs[Math.floor(((selected.episodes[0].facts.tip_at_first ?? selected.heights[0] - 1) + 1) / EPOCH)] ?? null
    : null;

  // --- the wedge joining the selected row to the details (side by side only), as on Home ---
  const gridRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLElement>(null);
  const wedgeRef = useRef<SVGSVGElement>(null);
  const rowEl = useRef<HTMLButtonElement | null>(null);
  const drawWedge = useCallback(() => {
    const w = wedgeRef.current, g = gridRef.current, l = listRef.current, d = sideRef.current, r = rowEl.current;
    if (!w) return;
    if (!wide || !g || !l || !d || !r || !r.isConnected) { w.style.display = "none"; return; }
    const G = g.getBoundingClientRect(), L = l.getBoundingClientRect(), D = d.getBoundingClientRect(), R = r.getBoundingClientRect();
    const rt = R.top - G.top, rb = R.bottom - G.top;
    const x0 = L.right - G.left - 1, wd = D.left - G.left + 1 - x0, dt = D.top - G.top + 1, db = D.bottom - G.top - 1;
    if (wd <= 0) { w.style.display = "none"; return; }
    const a = (wd * 0.6).toFixed(1), b = (wd * 0.4).toFixed(1);
    w.style.display = "block";
    w.style.left = `${x0}px`;
    w.setAttribute("width", String(wd));
    w.setAttribute("height", String(G.height));
    w.querySelector("[data-f]")?.setAttribute("d", `M0 ${rt} C${a} ${rt} ${b} ${dt} ${wd} ${dt} L${wd} ${db} C${b} ${db} ${a} ${rb} 0 ${rb} Z`);
    w.querySelector("[data-e]")?.setAttribute("d", `M0 ${rt} C${a} ${rt} ${b} ${dt} ${wd} ${dt} M${wd} ${db} C${b} ${db} ${a} ${rb} 0 ${rb}`);
  }, [wide]);
  useLayoutEffect(drawWedge, [drawWedge, selected, listRows.length]);
  useEffect(() => {
    if (!wide) return;
    let raf = 0;
    const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(drawWedge); };
    window.addEventListener("resize", later);
    const ro = new ResizeObserver(later);
    if (gridRef.current) ro.observe(gridRef.current);
    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize", later); ro.disconnect(); };
  }, [wide, drawWedge]);

  // a picked row (from the overview or a link) is scrolled into view
  const scrollTo = useRef<string | null>(null);
  useEffect(() => { scrollTo.current = picked; }, [picked]);
  useEffect(() => {
    if (!scrollTo.current || !rowEl.current || rowEl.current.dataset.row !== scrollTo.current) return;
    const el = rowEl.current, b = el.getBoundingClientRect();
    if (b.top < 0 || b.bottom > window.innerHeight) el.scrollIntoView({ block: "center" });
    scrollTo.current = null;
  });

  const rangeSeg = (
    <div className={`${s.seg} ${f.rangeSeg}`} role="group" aria-label="Range">
      {RANGES.map(r => <button key={r} type="button" aria-pressed={range === r} onClick={() => chooseRange(r)}>{RANGE_LABEL[r]}</button>)}
    </div>
  );

  const header = (
    <header className={f.head}>
      <div>
        <h1>Forks{summary?.episodes && <span className={f.count}>{plural(shown.length, "episode")}</span>}</h1>
        <div className={f.meta}>
          <span>Templates built on a block other than our best one</span>
          {summary?.tip_height != null && (
            <span>{range === "all" ? "all history" : `last ${RANGE_LABEL[range]}`}{summary.from_height != null ? ` · ${fmt(summary.from_height)}–${fmt(summary.tip_height)}` : ""}</span>
          )}
          <span title="An episode shows only when one of our feeds sent templates on that parent: pools we don't collect can fork unseen.">only pools we collect</span>
          <a href={METHODOLOGY} target="_blank" rel="noreferrer">methodology</a>
        </div>
      </div>
      {rangeSeg}
    </header>
  );

  let body: React.ReactNode;
  if (!summary) body = <section className={s.card}><p className={f.msg}>Loading…</p></section>;
  else if (summary.error) body = <section className={s.card}><p className={f.msg}>{summary.error}</p></section>;
  else if (!summary.enabled) body = <section className={s.card}><p className={f.msg}>Historical data is disabled on this deployment.</p></section>;
  else body = (
    <>
      <section className={`${s.card} ${f.card}`} aria-label="Episodes by pool">
        <div className={s.chead}>
          <div className={f.chips} role="group" aria-label="Kinds shown">
            {GROUPS.filter(g => counts[g]).map(g => (
              <button key={g} type="button" className={f.chip} aria-pressed={on.has(g)} onClick={() => toggle(g)}
                title={g === "invalid" ? "Work that could never make a valid block: an invalid parent, or an invalid coinbase on our own chain" : undefined}>
                <Swatch group={g} />{GROUP_LABEL[g]} <b>{fmt(counts[g]!)}</b>
              </button>
            ))}
          </div>
          <span className={s.sub}>rows are pools · one mark per episode</span>
        </div>
        <div className={f.cardBody}>
          {domain ? <Overview rows={shown} domain={domain} selected={selected?.key ?? null} onPick={pick} /> : <p className={f.msg}>No episodes in this range.</p>}
        </div>
      </section>
      {note && <p className={f.fact}>{note}</p>}
      {shown.length > 0 && (
        <div className={f.grid} ref={gridRef}>
          <section className={`${s.card} ${f.list}`} ref={listRef} aria-label="Episodes">
            <div className={s.chead}>
              <div className={s.title}><h2>Episodes</h2></div>
              <span className={s.sub}>{fmt(Math.min(listRows.length, shown.length))} of {fmt(shown.length)}, newest first</span>
            </div>
            <div className={f.rows}>
              {listRows.map(r => (
                <React.Fragment key={r.key}>
                  <ListRow row={r} open={r === selected} onPick={() => pick(r.key)}
                    rowRef={r === selected ? el => { rowEl.current = el; } : undefined} />
                  {!wide && r === selected && <div className={f.inline}><Detail key={r.key} row={r} range={range} providers={providers} /></div>}
                </React.Fragment>
              ))}
              {shown.length > LIST_FIRST && (
                <button type="button" className={f.more} onClick={() => setListAll(v => !v)}>
                  {listAll ? `Show ${LIST_FIRST}` : `Show all ${fmt(shown.length)}`}
                </button>
              )}
            </div>
          </section>
          {wide && selected && (
            <section className={`${s.card} ${f.side}`} ref={sideRef} aria-label="Selected episode">
              <Detail key={selected.key} row={selected} range={range} providers={providers} />
            </section>
          )}
          <svg className={s.wedge} ref={wedgeRef} aria-hidden="true" style={{ display: "none" }}>
            <path data-f="" className={s.wf} />
            <path data-e="" className={s.we} />
          </svg>
        </div>
      )}
    </>
  );

  return (
    <main className={`${s.page} ${f.page}`}>
      {header}
      {body}
    </main>
  );
}
