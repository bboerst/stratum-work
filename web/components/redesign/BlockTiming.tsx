"use client";

import React from "react";
import type { EmptyFirst, FirstTemplates } from "@/lib/blockPage";
import { AXIS_MIN_MS, logAxis, shortSpan, tickLabel } from "@/lib/blockPage";
import b from "./BlockPage.module.css";

// The Block page's timing (#459; docs/methodology.md, "The Block page"): per feed, its first template at the height and
// its first with transactions, after the earliest reliable feed's first template (receive times, not latency adjusted);
// and, in the findings, how long the feeds whose first template was empty sent only empty ones. One encoding for every
// feed; the names are labels only.

const fmt = (n: number) => n.toLocaleString("en-US");
const CLOCKS = "Two of our machines' clocks can differ by about 11 ms (up to 36 ms), so a difference under that isn't meaningful.";

function rowTitle(r: FirstTemplates["rows"][number], h: number): string {
  const first = r.firstMs === 0 ? "was the earliest" : `came ${shortSpan(r.firstMs)} after the earliest feed's`;
  const lines = [`${r.feed}: its first template for ${fmt(h)} ${first}.`];
  if (r.emptyMs === null) lines.push("Every template it sent at this height was empty (coinbase only).");
  else if (r.emptyMs > 0) lines.push(`That template was empty (coinbase only); its first with transactions came ${shortSpan(r.emptyMs)} later, at +${shortSpan(r.withTxMs as number)}.`);
  else lines.push("It already carried transactions.");
  if (r.usualFirstMs !== null) lines.push(`Usually (median over the heights before): first +${shortSpan(r.usualFirstMs)}${r.usualEmptyMs ? `, empty for ${shortSpan(r.usualEmptyMs)}` : ""}.`);
  lines.push(CLOCKS);
  return lines.join("\n");
}

/** Time to first template: one row per reliable feed, on a log axis; the feeds connected mid-height listed below. */
export function FirstTemplateChart({ data, height }: { data: FirstTemplates; height: number }) {
  if (data.rows.length === 0) {
    return (
      <p className={b.msg}>
        {data.midHeight.length
          ? "Every feed's collector may have connected after this height started (no template from it at the height before), so no first template can be placed."
          : "No templates were collected for this height."}
      </p>
    );
  }
  const max = Math.max(...data.rows.map(r => Math.max(r.firstMs, r.withTxMs ?? 0, r.usualFirstMs ?? 0)));
  const ax = logAxis(max);
  const pct = (ms: number) => `${ax.x(ms)}%`;
  const grid = ax.ticks.slice(1).map(t => <i key={t} className={b.gl} style={{ left: pct(t) }} />);
  return (
    <div className={b.body}>
      <div className={b.tf}>
        {data.rows.map(r => {
          const title = rowTitle(r, height);
          const empty = r.emptyMs !== 0;   // its first template was empty (or every one was)
          const end = r.withTxMs ?? ax.topMs;
          return (
            <React.Fragment key={r.feed}>
              <span className={b.lab} title={title}>{r.feed}</span>
              <div className={b.trk} title={title}>
                {grid}
                <span className={b.base} style={{ width: pct(r.firstMs) }} />
                {empty && <span className={b.gap} style={{ left: pct(r.firstMs), width: `${ax.x(end) - ax.x(r.firstMs)}%` }} />}
                {r.usualFirstMs !== null && <span className={b.usual} style={{ left: pct(r.usualFirstMs) }} />}
                <span className={`${b.mk} ${empty ? b.e : ""}`} style={{ left: pct(r.firstMs) }} />
                {empty && r.withTxMs !== null && <span className={b.mk} style={{ left: pct(r.withTxMs) }} />}
              </div>
              <span className={b.v}>
                {r.firstMs === 0 ? "first" : `+${shortSpan(r.firstMs)}`}
                {r.emptyMs === null ? <small> → none with tx</small> : r.emptyMs > 0 ? <small> → +{shortSpan(r.withTxMs as number)}</small> : null}
              </span>
            </React.Fragment>
          );
        })}
      </div>
      <div className={b.axis} aria-hidden="true">
        <span />
        <div className={b.ticks}>
          {ax.ticks.map((t, i) => <span key={t} className={i % 2 ? b.minor : undefined} style={{ left: pct(t) }}>{t === AXIS_MIN_MS ? `≤ ${tickLabel(t)}` : tickLabel(t)}</span>)}
        </div>
        <span style={{ textAlign: "right" }}>log time</span>
      </div>
      {data.midHeight.length > 0 && (
        <p className={b.mid} title="We have no template from these feeds at the height before: our collector may have connected after this height started, so their first template here is only an upper bound.">
          Connected mid-height, not placed ({data.midHeight.length}): {data.midHeight.join(", ")}
        </p>
      )}
    </div>
  );
}

export function FirstTemplateLegend() {
  return (
    <div className={b.legend}>
      <span><i className={`${b.lmk} ${b.e}`} aria-hidden="true" />Empty</span>
      <span><i className={b.lhatch} aria-hidden="true" />Until one with transactions</span>
      <span><i className={b.lmk} aria-hidden="true" />With transactions</span>
      <span title="The feed's median over the 20 heights before"><i className={b.lusual} aria-hidden="true" />Usual</span>
    </div>
  );
}

/** Empty templates first: how long each such feed sent only empty templates, as bars on a linear axis. */
export function EmptyFirstBars({ data, height }: { data: EmptyFirst; height: number }) {
  if (data.rows.length === 0 && data.onlyEmpty.length === 0) {
    return <p>No feed&apos;s first template for {fmt(height)} was empty{data.of ? ` (of ${data.of} feeds placed)` : ""}.</p>;
  }
  let top = 1000;
  while (top < data.maxMs) top *= 2;
  const x = (ms: number) => `${Math.min(100, (ms / top) * 100)}%`;
  const ticks = [0, top / 4, top / 2, (3 * top) / 4, top];
  return (
    <>
      {data.rows.length > 0 && (
        <>
          <div className={`${b.tf} ${b.narrowV}`}>
            {data.rows.map(r => {
              const title = `${r.feed}: its first template for ${fmt(height)} was empty (coinbase only); its first with transactions came ${shortSpan(r.emptyMs)} later.${r.usualEmptyMs !== null ? ` Usually (median over the heights before): ${r.usualEmptyMs ? shortSpan(r.usualEmptyMs) : "none"}.` : ""} What made it send empty work first isn't recorded.`;
              return (
                <React.Fragment key={r.feed}>
                  <span className={b.lab} title={title}>{r.feed}</span>
                  <div className={b.trk} title={title}>
                    {ticks.slice(1, -1).map(t => <i key={t} className={b.gl} style={{ left: x(t) }} />)}
                    <span className={b.gap} style={{ left: 0, width: x(r.emptyMs) }} />
                    {r.usualEmptyMs ? <span className={b.usual} style={{ left: x(r.usualEmptyMs) }} /> : null}
                  </div>
                  <span className={b.v}>{shortSpan(r.emptyMs)}</span>
                </React.Fragment>
              );
            })}
          </div>
          <div className={`${b.axis} ${b.narrowV}`} aria-hidden="true">
            <span />
            <div className={b.ticks}>{ticks.map((t, i) => <span key={t} className={i % 2 ? b.minor : undefined} style={{ left: x(t) }}>{tickLabel(t)}</span>)}</div>
            <span style={{ textAlign: "right" }}>empty for</span>
          </div>
        </>
      )}
      {data.onlyEmpty.length > 0 && (
        <p style={{ marginTop: 8 }}>Only empty templates at this height: {data.onlyEmpty.join(", ")}</p>
      )}
    </>
  );
}
