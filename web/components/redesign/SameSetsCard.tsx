"use client";

import React, { memo } from "react";
import { SET_COLOURS, slotColour, txRange, txUpperBound } from "@/lib/liveTable";
import type { SameSets, SetGroup } from "@/lib/sameSets";
import t from "./LiveTable.module.css";
import s from "./HomeCards.module.css";

// "Same transactions, right now" (#454; mockup docs/design/redesign, Home): the live table's feeds grouped by the
// exact transaction set of their latest template (lib/sameSets.ts), in the table's set colours (#450): Home derives
// the groups from the same rows and colour slots as the table, so a set looks the same in both, paused or not.

const fmt = (n: number) => n.toLocaleString("en-US");
const bound = (b: number) => `≤ ${fmt(txUpperBound(b))} tx`;
const boundTitle = (b: number) => { const [lo, hi] = txRange(b); return `${b} merkle branches: ${fmt(lo)} to ${fmt(hi)} transactions, coinbase included.`; };

function setTitle(g: SetGroup, height: number | null): string {
  const at = height !== null ? ` for ${fmt(height)}` : "";
  if (g.feeds.length < 2) return `Only ${g.feeds[0]} has this set${at} right now, so it has no colour. ${boundTitle(g.branches)}`;
  return `${g.feeds.length} feeds received exactly these transactions, in this order${at}: ${g.feeds.join(", ")}. ` +
    (g.slot === undefined ? `More than ${SET_COLOURS} sets are shared right now, so this one has no colour. ` : "") +
    `Matching right now isn't on its own a shared template provider (that needs most of their sets over an epoch). ${boundTitle(g.branches)}`;
}

function SameSetsCard({ data, onHoverSet, hoverSet }: { data: SameSets; onHoverSet: (k: string | null) => void; hoverSet: string | null }) {
  const { height, shared, solo, empty, previous, feeds } = data;
  const onHeight = feeds - previous.length;
  const largest = shared.length ? shared[0].feeds.length : solo.length ? 1 : 0;
  const sets = shared.length + solo.length;
  return (
    <section className={`${t.card} ${s.card} ${s.sets}`} aria-label="Same transactions, right now">
      <div className={t.chead}>
        <div className={t.title}>
          <h2>Same transactions, right now</h2>
          {height !== null && <span className={t.sub}>{fmt(height)}</span>}
        </div>
      </div>
      {feeds === 0 ? <div className={s.msg}>Waiting for templates…</div> : (
        <>
          <dl className={s.stats}>
            <div title={`Feeds with a template for ${height !== null ? fmt(height) : "the current height"}, of the feeds shown (the Feeds filter applies)`}>
              <dt>on this height</dt><dd>{onHeight}<small> of {feeds}</small></dd>
            </div>
            <div title="Distinct non-empty transaction sets among those feeds' latest templates"><dt>sets</dt><dd>{sets}</dd></div>
            <div title="The most feeds carrying one set"><dt>largest</dt><dd>{largest}<small> feed{largest === 1 ? "" : "s"}</small></dd></div>
          </dl>
          <ul className={s.setList}>
            {shared.map(g => {
              const colour = slotColour(g.slot);
              return (
                <li key={g.key} className={hoverSet === g.key ? s.hl : undefined} title={setTitle(g, height)}
                  onMouseEnter={() => onHoverSet(g.key)} onMouseLeave={() => onHoverSet(null)}>
                  <span className={t.tset} aria-hidden="true" style={colour ? { color: colour } : undefined}>{colour ? "██████" : "▁▁▁▁▁▁"}</span>
                  <span className={s.who}>{g.feeds.join(" · ")}</span>
                  <span className={`${t.num} ${s.m}`}>{bound(g.branches)}</span>
                </li>
              );
            })}
            {solo.length > 0 && (
              <li className={s.rest} title="Sets only one feed has right now: no colour, as in the table">
                <span className={t.tset} aria-hidden="true">▁▁▁▁▁▁</span>
                <span className={s.who}>
                  {solo.map((g, i) => (
                    <span key={g.key} title={setTitle(g, height)} onMouseEnter={() => onHoverSet(g.key)} onMouseLeave={() => onHoverSet(null)}>
                      {i > 0 && " · "}{g.feeds[0]}
                    </span>
                  ))}
                </span>
                <span className={s.m}>one feed each</span>
              </li>
            )}
            {empty.length > 0 && (
              <li className={s.rest} title="Latest template is empty (coinbase only): no transaction set to compare">
                <span className={t.tset} aria-hidden="true">░░░░░░</span>
                <span className={s.who}>{empty.join(" · ")}</span>
                <span className={s.m}>empty</span>
              </li>
            )}
            {previous.length > 0 && (
              <li className={s.rest} title={`No template for ${height !== null ? fmt(height) : "the current height"} yet, so not compared`}>
                <span className={t.tset} aria-hidden="true">······</span>
                <span className={`${s.who} ${t.dim}`}>{previous.join(" · ")}</span>
                <span className={s.m}>{height !== null ? `on ${fmt(height - 1)}` : "previous height"}</span>
              </li>
            )}
          </ul>
        </>
      )}
    </section>
  );
}

export default memo(SameSetsCard);
