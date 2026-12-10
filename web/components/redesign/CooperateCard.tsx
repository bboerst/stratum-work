"use client";

import React, { useMemo } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useEpochProviders } from "@/visuals/framework/data";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { coalition, columnBands, columnFirst, countText, isComplete, EPOCH_BLOCKS, type Band, type Coalition } from "@/lib/cooperate";
import { GREY } from "@/lib/templateProviders";
import type { GroupColumn } from "@/lib/templateProviders";
import t from "./LiveTable.module.css";
import s from "./HomeCards.module.css";

// "Who would have to cooperate" (#454; mockup docs/design/redesign, Home): per difficulty epoch, the fewest template
// providers that together built more than half of its blocks (lib/cooperate.ts), as stacked columns of block share
// per provider for the last 12 epochs and the current one so far. Data: /api/template-providers through
// useEpochProviders, as on Template providers (the link).

/** The last 12 full epochs and the current one so far. */
const EPOCHS = 13;
/** Providers drawn in their own colour per column; smaller ones are one grey band. */
const NAMED = 3;
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (n: number, tot: number) => (tot ? `${((n / tot) * 100).toFixed(1)}%` : "–");
const epochOf = (c: GroupColumn) => Math.floor((columnFirst(c) ?? 0) / EPOCH_BLOCKS);
const heights = (c: GroupColumn) => {
  const first = columnFirst(c) ?? 0;
  return isComplete(c) ? `${fmt(first)}–${fmt(first + EPOCH_BLOCKS - 1)}` : `${fmt(first)}–, ${fmt(c.tot)} of 2,016 so far`;
};

function coverage(c: Coalition): string {
  const parts = [`${fmt(c.notCollected)} by pools none of our feeds pay`, `${fmt(c.unidentified)} by unidentified pools`];
  if (c.minerBuilt) parts.push(`${fmt(c.minerBuilt)} miner-built (one unit per template creator)`);
  return `Of ${fmt(c.tot)} blocks: ${parts.join(", ")}.`;
}

function rangeNote(c: Coalition): string {
  if (c.k === null) return "";
  return c.lo === c.hi
    ? "Moving the blocks we can't place anywhere (each its own provider, or all with the largest) doesn't change it."
    : `The blocks we can't place could make it ${c.lo} (all with the largest) to ${c.hi} (each its own provider).`;
}

/** The column's hover: the count, what it rests on, coverage. */
function columnTitle(col: GroupColumn, c: Coalition): string {
  return [
    `Epoch ${epochOf(col)} · blocks ${heights(col)}`,
    c.k === null ? "No blocks." : `${countText(c)} template provider${c.k === 1 && c.lo === c.hi ? "" : "s"} together built more than half of the blocks (${pct(c.top, c.tot)} the largest ${c.k}).`,
    rangeNote(c),
    coverage(c),
    "Inferred: blocks count for the provider whose feeds' templates pay the block's pool, not proven by the block's own transactions.",
    isComplete(col) ? "" : "The current epoch: provisional until its 2,016 blocks are in.",
  ].filter(Boolean).join("\n");
}

type Epoch = { col: GroupColumn; c: Coalition; bands: Band[] };

/** One stacked column per epoch, the count above it, the 50% line. Its own component, so the measured box mounts with it. */
function EpochChart({ eps }: { eps: readonly Epoch[] }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(560);
  const H = 150, top = 22, bot = 18, n = eps.length;
  const gap = n > 14 ? 3 : 6;
  const W = Math.max(120, width - 4);   // room for the current epoch's dashed outline
  const cw = n ? Math.max(4, (W - gap * (n - 1)) / n) : 0;
  const Y = (f: number) => top + H * (1 - f);

  return (
    <div ref={ref} className={s.svgBox}>
      <svg width="100%" height={top + H + bot} viewBox={`-2 0 ${width} ${top + H + bot}`} role="img" aria-label="Block share per template provider, one column per difficulty epoch">
        <desc>Each column is one 2,016-block epoch, stacked by template provider; the number above it is the fewest providers that built more than half of its blocks; the dashed line is half. The last column is the current epoch so far.</desc>
        <defs>
          <pattern id="coop-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="4" height="4" fill="var(--sw-card)" />
            <line x1="0" y1="0" x2="0" y2="4" stroke="var(--sw-hatch)" strokeWidth="1.4" />
          </pattern>
        </defs>
        {eps.map(({ col, c, bands }, i) => {
          const x = i * (cw + gap);
          const done = isComplete(col);
          const first = columnFirst(col);
          let acc = 0;
          const prev = eps[i - 1]?.c;
          const changed = !!prev && countText(prev) !== countText(c);
          return (
            <a key={col.label} href={first !== null ? `/providers/${first}` : "/providers"} aria-label={`Epoch ${epochOf(col)}: ${countText(c)} providers for half`}>
              <title>{columnTitle(col, c)}</title>
              <g opacity={done ? 1 : 0.62}>
                {bands.map(b => {
                  const f = c.tot ? b.n / c.tot : 0;
                  const ya = Y(acc + f), yb = Y(acc);
                  acc += f;
                  return <rect key={b.kind + b.name} x={x} y={ya} width={cw} height={Math.max(0, yb - ya - (cw > 8 ? 1 : 0))}
                    fill={b.kind === "unplaced" ? "url(#coop-hatch)" : b.colour} />;
                })}
              </g>
              {!done && <rect x={x - 1.5} y={Y(1) - 1.5} width={cw + 3} height={H + 3} fill="none" stroke="var(--sw-muted)" strokeDasharray="3 3" />}
              {cw >= 11 && (
                <text x={x + cw / 2} y={top - 8} fontSize={12} textAnchor="middle" fontWeight={changed ? 700 : 400}
                  fill={changed ? "var(--sw-text)" : "var(--sw-muted)"}>{countText(c)}</text>
              )}
              {(i === 0 || i === n - 1 || (n > 6 && i === Math.floor(n / 2))) && (
                <text x={i === n - 1 ? x + cw : i === 0 ? x : x + cw / 2} y={top + H + 14} fontSize={11}
                  textAnchor={i === n - 1 ? "end" : i === 0 ? "start" : "middle"} fill="var(--sw-dim)">
                  {done ? `epoch ${epochOf(col)}` : `${epochOf(col)} so far`}
                </text>
              )}
            </a>
          );
        })}
        <line x1={0} x2={W} y1={Y(0.5)} y2={Y(0.5)} stroke="var(--sw-warn)" strokeWidth={1.2} strokeDasharray="4 3" pointerEvents="none" />
        <rect x={0} y={Y(0.5) - 7} width={26} height={14} fill="var(--sw-card)" pointerEvents="none" />
        <text x={2} y={Y(0.5) + 4} fontSize={11} fill="var(--sw-warn)" pointerEvents="none">50%</text>
      </svg>
    </div>
  );
}

function CooperateCard() {
  const { columns, error } = useEpochProviders({ epochs: EPOCHS });
  const eps = useMemo(() => (columns ?? []).map(col => ({ col, c: coalition(col), bands: columnBands(col, NAMED, GREY) })), [columns]);
  const last = useMemo(() => [...eps].reverse().find(e => isComplete(e.col)) ?? null, [eps]);

  return (
    <section className={`${t.card} ${s.card} ${s.coop}`} aria-label="Who would have to cooperate">
      <div className={t.chead}>
        <div className={t.title}><h2>Who would have to cooperate</h2></div>
        <Link href="/providers" className={t.btn}>Template providers<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></Link>
      </div>
      {error && !last ? <div className={s.msg}>{error}</div> : !last ? <div className={s.msg}>Loading template providers…</div> : (
        <div className={s.coopBody}>
          <div className={s.side}>
            <div className={s.big} title={columnTitle(last.col, last.c)}>
              {countText(last.c)}<small>provider{last.c.k === 1 && last.c.lo === last.c.hi ? "" : "s"}</small>
            </div>
            <div className={s.bigSub}>
              built more than half of epoch {epochOf(last.col)}&apos;s blocks ({pct(last.c.top, last.c.tot)}), the last full epoch
            </div>
            <ul className={s.legend}>
              {last.bands.map(b => (
                <li key={b.kind + b.name} title={b.group?.feeds.length ? `Feeds: ${b.group.feeds.join(", ")}` : b.kind === "unplaced" ? coverage(last.c) : undefined}>
                  <i className={b.kind === "unplaced" ? `${s.sw} sw-hatch` : s.sw} style={b.kind === "unplaced" ? undefined : { background: b.colour }} aria-hidden="true" />
                  <span>{b.name}</span>
                  <span className={t.num}>{pct(b.n, last.c.tot)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className={s.chartBox}>
            <div className={s.ctitle}>providers needed for 50%, by epoch</div>
            <EpochChart eps={eps} />
          </div>
        </div>
      )}
      <div className={t.note}>
        A template provider is feeds receiving identical transaction sets; who runs it isn&apos;t known. Blocks count for
        the provider by the pool they pay, not by their own transactions, so the count is inferred.
      </div>
    </section>
  );
}

// no props: Home re-renders on every template, this card only when its own data does
export default React.memo(CooperateCard);
