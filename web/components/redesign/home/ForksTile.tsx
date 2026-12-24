"use client";

import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useForksSummary } from "@/visuals/framework/data";
import type { GroupColumn } from "@/lib/templateProviders";
import type { FeedShare } from "@/lib/feedShares";
import { tileHeights, type TileEpisode } from "@/lib/homeForks";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { ForkAxis, ForkEpisode, useForkViews } from "../ForkEpisode";
import { usePerfGate } from "@/lib/perfReady";
import s from "./Home.module.css";

// The Forks tile on the redesign's Home (#478): the newest fork episodes, each a timeline of how much of the hashrate
// (as share of blocks) built on each competing block, from the first template to the next block (lib/homeForks.ts).
// Each row is the episode the Forks page lists too (../ForkEpisode.tsx).

/** At most this many heights are read; the tile shows as many as fit. */
const MAX_ROWS = 20;

interface Props {
  columns: readonly GroupColumn[] | null;
  byFeed: ReadonlyMap<string, FeedShare> | null;
  /** The left column, whose height this tile matches (wide screens). */
  matchRef: React.RefObject<HTMLElement | null>;
}

function ForksTile({ columns, byFeed, matchRef }: Props) {
  const { summary, loaded, load } = useForksSummary("6e");
  const needsWide = Boolean(summary?.episodes && tileHeights(summary.episodes as TileEpisode[]).length < MAX_ROWS);
  const episodes = useMemo(() => {
    const wide = loaded["26e"]?.episodes;
    return (wide ?? summary?.episodes ?? []) as TileEpisode[];
  }, [summary, loaded]);
  const rows = useMemo(() => tileHeights(episodes).slice(0, MAX_ROWS), [episodes]);
  // fewer recent forks than the tile holds: read the longer range (once)
  useEffect(() => {
    if (needsWide && !loaded["26e"]) load("26e");
  }, [needsWide, loaded, load]);
  const { views: byHeight, max, pending } = useForkViews(rows, columns, byFeed);
  const summarySettled = summary !== null && (!needsWide || loaded["26e"] !== undefined);
  const views = useMemo(() => (byHeight ? rows.flatMap(r => byHeight.get(r.height) ?? []) : null), [rows, byHeight]);
  const [now] = useState(() => Date.now());
  const { ref: axisRef, width: axisWidth } = useElementWidth<HTMLDivElement>(0);
  usePerfGate("forks-tile", summarySettled && !pending && (!views || views.length === 0 || axisWidth > 0));

  // as tall as the left column; the rows that don't fit are hidden
  const card = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = card.current, box = list.current, left = matchRef.current;
    if (!el || !box || !left) return;
    const fit = () => {
      const single = window.matchMedia("(max-width: 1000px)").matches;
      el.style.height = single ? "" : `${left.offsetHeight}px`;
      const kids = [...box.children] as HTMLElement[];
      kids.forEach(k => { k.style.display = ""; });
      if (single) { kids.forEach((k, i) => { k.style.display = i < 4 ? "" : "none"; }); return; }
      const bottom = box.getBoundingClientRect().bottom;
      for (const k of kids) if (k.getBoundingClientRect().bottom > bottom + 1) k.style.display = "none";
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(left);
    window.addEventListener("resize", fit);
    return () => { ro.disconnect(); window.removeEventListener("resize", fit); };
  }, [matchRef, views, axisWidth]);

  return (
    <section className={`${s.card} ${s.forks}`} ref={card} aria-label="Forks">
      <div className={s.cardHead}>
        <Link href="/forks" className={s.cardHeadLink} title="Open Forks">
          <h2>Forks</h2>
          <span className={s.more} aria-hidden="true">›</span>
        </Link>
      </div>
      <div className={s.fks} ref={list}>
        {views?.map(v => <ForkEpisode key={v.height} v={v} w={axisWidth} max={max} now={now} />)}
        {!views && <p className={s.note}>{summary?.error ?? "Loading forks…"}</p>}
        {views && views.length === 0 && !pending && <p className={s.note}>No forks in the last 26 difficulty epochs.</p>}
      </div>
      <ForkAxis max={max} width={axisWidth} axisRef={axisRef} />
      <Link href="/forks" className={s.viewMore}>View more ›</Link>
    </section>
  );
}

export default memo(ForksTile);
