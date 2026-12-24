"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { GROUPS, GROUP_LABEL, fmtDuration, groupOf, type ForkEpisode as Episode, type ForkGroup } from "@/lib/forksPage";
import { episodeDescription } from "@/lib/forksPath";
import { agoText, listHeights, type HeightRow } from "@/lib/homeForks";
import type { GroupColumn } from "@/lib/templateProviders";
import type { FeedShare } from "@/lib/feedShares";
import { useFeedShares, useForksSummary, useTemplateProviders } from "@/visuals/framework/data";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { ForkAxis, ForkEpisode, ForkEpisodePending, otherColour, useForkViews } from "./ForkEpisode";
import { InfoTip } from "@/components/TouchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import h from "./home/Home.module.css";
import f from "./ForksPage.module.css";

// The Forks page (#462, #478; app/forks/page.tsx): every fork episode of Bitcoin's chain we hold, newest first, each
// drawn as the Home Forks tile draws it (./ForkEpisode.tsx, one component for both), on one shared time axis. Rows are
// shown a page at a time and each row's runs are read only once it is shown. Another chain's episodes, which have no
// bands to draw, are one line each, off by default. A short link (/forks/<height>[/<kind>], lib/forksPath.ts) or an
// older ?parent= link opens the page at its episode, marked. Data only through visuals/framework/data.ts; the kinds
// are the server's (docs/methodology.md, "Forks").

const fmt = (n: number) => n.toLocaleString("en-US");
const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#forks";
/** Rows per page ("show more" adds this many). */
const PAGE = 20;

/** The square a filter chip shows: the other block's colour in the episode drawing. */
const GROUP_KIND: Record<ForkGroup, string> = {
  stale: "stale", bitcoin_block: "bitcoin_block", never_appeared: "never_appeared", invalid: "invalid_parent",
  undetermined: "undetermined", other_chain: "other_chain",
};
const GROUP_HINT: Partial<Record<ForkGroup, string>> = {
  invalid: "Work that could never make a valid block: an invalid parent, or an invalid coinbase on our own chain",
  other_chain: "Another chain's blocks mined on the same endpoints: listed one line each",
};

const at = (e: Pick<Episode, "first_ms" | "from_ms">) => e.first_ms ?? e.from_ms;

/** The parent a link asks for: a short link's (resolved on the server), or an older link's ?parent=. */
function linkedParent(initial: string | null): string | null {
  if (initial) return initial;
  if (typeof window === "undefined") return null;
  const p = new URLSearchParams(window.location.search).get("parent");
  return p && /^[0-9a-f]{64}$/i.test(p) ? p.toLowerCase() : null;
}

/** Bitcoin's forks, a page at a time, on one shared time axis (mounted once the summary is read, so the axis is measured). */
function ForkList({ rows, shown, columns, byFeed, hit, now, emptyText, onMore }: {
  rows: readonly HeightRow<Episode>[]; shown: readonly HeightRow<Episode>[]; columns: readonly GroupColumn[] | null;
  byFeed: ReadonlyMap<string, FeedShare> | null; hit: number | null; now: number; emptyText: string; onMore: () => void;
}) {
  const { views, max, pending, failed } = useForkViews(shown, columns, byFeed);
  const { ref: axisRef, width } = useElementWidth<HTMLDivElement>(0);
  usePerfGate("forks-list", !pending && (shown.length === 0 || width > 0));
  return (
    <section className={`${h.card} ${f.list}`} aria-label="Forks of Bitcoin's chain">
      <ForkAxis max={max} width={width} axisRef={axisRef} className={f.axisTop} />
      {rows.length === 0 && <p className={f.empty}>{emptyText}</p>}
      {rows.length > 0 && (
        <div className={f.rows}>
          {shown.map(r => {
            const v = views?.get(r.height);
            return v
              ? <ForkEpisode key={r.height} v={v} w={width} max={max} now={now} hit={hit === r.height} showBuilders />
              : <ForkEpisodePending key={r.height} row={r} now={now} hit={hit === r.height} failed={failed.has(r.height)} />;
          })}
        </div>
      )}
      {rows.length > shown.length && (
        <button type="button" className={f.more} onClick={onMore}>
          show more ({fmt(Math.min(PAGE, rows.length - shown.length))} of {fmt(rows.length - shown.length)}) ›
        </button>
      )}
    </section>
  );
}

/** initial: the episode a short link opens (resolved on the server) and the range it was found in. */
export default function ForksPage({ initial = null }: { initial?: { range: "6e" | "26e" | "all"; parent: string } | null }) {
  // every episode we hold (a short link's range only says where the server found it)
  const { summary } = useForksSummary("all");
  const { shares, byFeed, error: sharesError } = useFeedShares();
  const providers = useTemplateProviders();
  const columns = providers.data?.columns ?? null;
  usePerfGate(
    "forks-page",
    summary !== null && (shares !== null || sharesError !== null) && (providers.data !== null || providers.missing || providers.error !== null),
    { page: true },
  );
  const [on, setOn] = useState<Set<ForkGroup>>(() => new Set(GROUPS.filter(g => g !== "other_chain")));
  const [pages, setPages] = useState(1);
  const [otherPages, setOtherPages] = useState(1);
  const [expandedOther, setExpandedOther] = useState<Set<string>>(() => new Set());
  const [now] = useState(() => Date.now());
  const [target] = useState(() => linkedParent(initial?.parent ?? null));
  // the link's episode, once the summary has been read: where it is in the list (null: not in it)
  const [hit, setHit] = useState<{ height: number | null; parent: string } | null | undefined>(undefined);

  const all = useMemo(() => (summary?.episodes ?? []) as Episode[], [summary]);
  const bitcoin = useMemo(() => all.filter(e => e.kind !== "other_chain"), [all]);
  const others = useMemo(() => all.filter(e => e.kind === "other_chain").sort((a, b) => at(b) - at(a)), [all]);
  const { rows, counts, episodeCounts, shownEpisodes } = useMemo(() => listHeights(bitcoin, on), [bitcoin, on]);
  const shownRows = useMemo(() => rows.slice(0, pages * PAGE), [rows, pages]);

  // A link's episode: its kind shown, and enough pages to reach it (set while rendering, once the summary is read).
  if (target && hit === undefined && summary?.episodes) {
    const e = all.find(x => x.parent === target);
    if (!e) setHit(null);
    else {
      const g = groupOf(e);
      const nextOn = on.has(g) ? on : new Set(on).add(g);
      if (nextOn !== on) setOn(nextOn);
      if (e.kind === "other_chain") setOtherPages(Math.floor(others.indexOf(e) / PAGE) + 1);
      else setPages(Math.floor(listHeights(bitcoin, nextOn).rows.findIndex(r => r.height === e.height) / PAGE) + 1);
      setHit({ height: e.kind === "other_chain" ? null : e.height, parent: e.parent });
    }
  }

  // ... and scrolled into view once it is drawn (once)
  const scrolled = useRef(false);
  useEffect(() => {
    if (!hit || scrolled.current) return;
    const el = document.querySelector<HTMLElement>(hit.height !== null ? `[data-height="${hit.height}"]` : `[data-parent="${hit.parent}"]`);
    if (!el) return;
    scrolled.current = true;
    el.scrollIntoView({ block: "center" });
  });

  const toggle = (g: ForkGroup) => setOn(s => { const n = new Set(s); if (n.has(g)) n.delete(g); else n.add(g); return n; });
  const toggleOther = (parent: string) => setExpandedOther(s => { const n = new Set(s); if (n.has(parent)) n.delete(parent); else n.add(parent); return n; });
  const otherOn = on.has("other_chain");
  const shownOthers = otherOn ? others.slice(0, otherPages * PAGE) : [];
  const bitcoinGroups = GROUPS.filter(g => g !== "other_chain" && counts[g]);
  const plural = (n: number, unit: string) => `${fmt(n)} ${n === 1 ? unit : `${unit}s`}`;
  const headCountTitle = shownEpisodes > rows.length
    ? `${plural(rows.length, "Bitcoin height")} shown (${plural(shownEpisodes, "episode")}; one row per height)`
    : `${plural(rows.length, "Bitcoin height")} shown (one row per height)`;
  const chipTitle = (g: ForkGroup) => {
    const hint = GROUP_HINT[g];
    if (g === "other_chain") return `${plural(others.length, "episode")} on other chains${hint ? ` — ${hint}` : ""}`;
    const hc = counts[g] ?? 0, ec = episodeCounts[g] ?? 0;
    const unit = ec > hc ? `${plural(hc, "height")} (${plural(ec, "episode")})` : plural(hc, "height");
    return `${unit} in this filter${hint ? ` — ${hint}` : ""}`;
  };

  const header = (
    <header className={f.head}>
      <div>
        <h1>
          Forks
          {summary?.episodes && (
            <InfoTip text={headCountTitle} className={f.count}>{plural(rows.length, "height")}</InfoTip>
          )}
        </h1>
        <div className={f.meta}>
          {summary?.tip_height != null && (
            <span>all history{summary.from_height != null ? ` · ${fmt(summary.from_height)}–${fmt(summary.tip_height)}` : ""}</span>
          )}
          <InfoTip text="An episode shows only when one of our feeds sent templates on that parent: pools we don't collect can fork unseen.">only pools we collect</InfoTip>
          <a href={METHODOLOGY} target="_blank" rel="noreferrer">methodology</a>
        </div>
      </div>
    </header>
  );

  let body: React.ReactNode;
  if (!summary) body = <section className={h.card}><p className={f.empty}>Loading…</p></section>;
  else if (summary.error) body = <section className={h.card}><p className={f.empty}>{summary.error}</p></section>;
  else if (!summary.enabled) body = <section className={h.card}><p className={f.empty}>Historical data is disabled on this deployment.</p></section>;
  else body = (
    <>
      <div className={f.chips} role="group" aria-label="Kinds shown">
        {bitcoinGroups.map(g => {
          const hasInfo = Boolean(GROUP_HINT[g]) || (episodeCounts[g] ?? 0) > (counts[g] ?? 0);
          return (
            <React.Fragment key={g}>
              <button type="button" className={f.chip} aria-pressed={on.has(g)} onClick={() => toggle(g)}>
                <i style={{ background: otherColour(GROUP_KIND[g]) }} />
                {GROUP_LABEL[g]} <b>{fmt(counts[g]!)}</b>
              </button>
              {hasInfo && <InfoTip iconOnly label={`About ${GROUP_LABEL[g]}`} text={chipTitle(g)} />}
            </React.Fragment>
          );
        })}
        {bitcoinGroups.length > 0 && others.length > 0 && <span className={f.chipSep} aria-hidden="true" />}
        {others.length > 0 && (
          <>
            <button type="button" className={f.chip} aria-pressed={otherOn} onClick={() => toggle("other_chain")}>
              <i className={f.otherKey} />
              {GROUP_LABEL.other_chain} <b>{plural(others.length, "episode")}</b>
            </button>
            <InfoTip iconOnly label={`About ${GROUP_LABEL.other_chain}`} text={chipTitle("other_chain")} />
          </>
        )}
      </div>
      {hit === null && <p className={f.fact}>That episode isn&apos;t in the list.</p>}
      <ForkList rows={rows} shown={shownRows} columns={columns} byFeed={byFeed} hit={hit?.height ?? null} now={now}
        emptyText={otherOn && others.length > 0 ? "No Bitcoin forks of the chosen kinds." : "No forks of the chosen kinds."}
        onMore={() => setPages(p => p + 1)} />
      {otherOn && others.length > 0 && (
        <section className={`${h.card} ${f.others}`} aria-label="Other chain">
          <h2>Other chain <span className={f.count}>{plural(others.length, "episode")}</span></h2>
          {shownOthers.map(e => {
            const isOpen = expandedOther.has(e.parent);
            const desc = episodeDescription(e);
            return (
              <div key={e.parent} className={`${f.olineWrap} ${hit?.parent === e.parent ? f.olineHit : ""}`} data-parent={e.parent}>
                <button type="button" className={f.oline} aria-expanded={isOpen} onClick={() => toggleOther(e.parent)} title={desc}>
                  <span>{fmt(e.height)}</span>
                  <span>{fmt(e.pools.length)} {e.pools.length === 1 ? "pool" : "pools"}</span>
                  <span>{fmtDuration(e.duration_ms)}</span>
                  <span className={f.age}>{agoText(at(e), now)} ago</span>
                  <span className={f.hash}>{e.parent}</span>
                  <span className={f.olineCaret} aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                </button>
                {isOpen && (
                  <div className={f.olineDetail}>
                    <div>{desc} · {agoText(at(e), now)} ago</div>
                    <div className={f.olineHash}>{e.parent}</div>
                  </div>
                )}
              </div>
            );
          })}
          {others.length > shownOthers.length && (
            <button type="button" className={f.more} onClick={() => setOtherPages(p => p + 1)}>
              show more ({fmt(Math.min(PAGE, others.length - shownOthers.length))} of {fmt(others.length - shownOthers.length)}) ›
            </button>
          )}
        </section>
      )}
    </>
  );

  return (
    <main className={`${h.page} ${f.page} font-ui text-sw-text`}>
      {header}
      {body}
    </main>
  );
}
