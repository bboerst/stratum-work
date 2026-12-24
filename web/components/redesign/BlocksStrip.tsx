"use client";

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { Block } from "@/types/blockTypes";
import type { BlockCredit } from "@/lib/blockProviders";
import { ageLabel, knownPoolName, stripScrollFor, stripTileMax, unattributedStatus } from "@/lib/stripBlocks";
import { formatUpdatedAge, formatUpdatedTitle, isQuietFeed } from "@/lib/relativeAge";
import { useNow } from "@/lib/useNow";
import { useBlockCredits, useRecentBlocks, useTipPools, type BlockCreditsView, type TipPoolsView } from "@/visuals/framework/data";
import { usePerfGate } from "@/lib/perfReady";
import s from "./BlocksStrip.module.css";

// The compact blocks strip (#441; mockup docs/design/redesign, "Blocks" style B). One tile per block of our active
// chain: height, age, the pool's dot (what its coinbase pays or names) and the template provider that built it,
// inferred from the block's own transaction set (lib/blockProviders.ts, docs/methodology.md "A block's template
// provider"), never from its pool. A block without a provider says why (not matched, pool not collected, …) and its top
// is hatched. First, an amber "live" tile (or a custom slot, e.g. latest changes) for the next height. Details on
// hover, and on a first tap on a touch screen (#349); a click (a second tap) opens the block's page.

const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#a-blocks-template-provider";

const fmt = (n: number) => n.toLocaleString("en-US");
const list = (xs: readonly string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** The tile's second line: the template provider's name (several: each), or what's missing plus the coinbase pool. */
function ProviderMark({ credit, pool }: { credit: BlockCredit | undefined; pool: string | null }) {
  if (!credit) return <span className={s.pvm} />;
  switch (credit.state) {
    case "provider":
    case "several": {
      // two providers can share a name (the same pool has most blocks in both): their feeds tell them apart
      const dup = (n: string) => credit.providers.filter(p => p.name === n).length > 1;
      const label = (p: BlockCredit["providers"][number]) =>
        dup(p.name) && p.feeds.length > 0 ? `${p.name} (${p.feeds[0]}${p.feeds.length > 1 ? ` +${p.feeds.length - 1}` : ""})` : p.name;
      return (
        <span className={s.pvm}>
          {credit.providers.map((p, i) => (
            <span key={i}>
              {i > 0 && <span className={s.pvsep}>/</span>}
              {label(p)}
            </span>
          ))}
        </span>
      );
    }
    default: {
      const status = unattributedStatus(credit.state);
      const known = knownPoolName(credit.pool) ?? knownPoolName(pool);
      return (
        <span className={`${s.pvm} ${known ? s.pvmTwo : ""}`}>
          <b>{status}</b>
          {known && <span className={s.pvpool}>({known})</span>}
        </span>
      );
    }
  }
}

interface TileProps {
  block: Block;
  credit: BlockCredit | undefined;
  selected: boolean;
  age: string;
  onEnter: (key: string, el: HTMLElement) => void;
  onLeave: () => void;
  onActivate: (key: string, el: HTMLElement, height: number, touch: boolean) => void;
}

const BlockTile = memo(function BlockTile({ block, credit, selected, age, tall, onEnter, onLeave, onActivate }: TileProps & { tall?: boolean }) {
  const pool = block.mining_pool?.name ?? null;
  const shown = credit?.state === "provider" || credit?.state === "several";
  const touch = useRef(false);
  const key = String(block.height);
  return (
    <Link
      href={`/height/${block.height}`}
      data-block-height={block.height}
      aria-label={`Block ${fmt(block.height)}${pool ? `, mined by ${pool}` : ""}`}
      aria-current={selected ? "page" : undefined}
      className={`${s.blk} ${selected ? s.sel : ""} ${credit && !shown ? s.unk : ""}`}
      onPointerDown={e => { touch.current = e.pointerType === "touch"; }}
      onMouseEnter={e => onEnter(key, e.currentTarget)}
      onMouseLeave={onLeave}
      onFocus={e => onEnter(key, e.currentTarget)}
      onBlur={onLeave}
      onClick={e => {
        // Let modified clicks (Cmd/Ctrl/Shift/Alt) open in a new tab/window natively.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        onActivate(key, e.currentTarget, block.height, touch.current);
      }}
    >
      {(block.stale_siblings?.length ?? 0) > 0 && <span className={s.stack} aria-hidden="true" />}
      {selected && <span className={s.ring} aria-hidden="true" />}
      <span className={s.h}>
        {fmt(block.height)}
        {(block.analysis?.flags?.length ?? 0) > 0 && <span className={s.flag} aria-label="findings">!</span>}
        {!tall && <small>{age}</small>}
      </span>
      <ProviderMark credit={credit} pool={pool} />
      {tall && <span className={s.age}>{age === "now" ? "now" : `${age} ago`}</span>}
    </Link>
  );
});

/** Compact relative age on the live/being-mined tile (#324): subscribes to the shared 1s clock so the strip doesn't re-render. */
const NextTileAge = memo(function NextTileAge({ latestAt }: { latestAt: number | null }) {
  const now = useNow(1000, latestAt !== null);
  if (latestAt === null) return <small className={s.kick}>live</small>;
  const quiet = isQuietFeed(latestAt, now);
  const title = formatUpdatedTitle(latestAt, now);
  return (
    <small className={`${s.kick} ${s.kickAge} ${quiet ? s.kickQuiet : ""}`} title={title} aria-label={title}>
      {formatUpdatedAge(latestAt, now)}
    </small>
  );
});

const NextPopoverUpdated = memo(function NextPopoverUpdated({ latestAt }: { latestAt: number | null }) {
  const now = useNow(1000, latestAt !== null);
  if (latestAt === null) return null;
  const quiet = isQuietFeed(latestAt, now);
  return <p className={quiet ? s.popQuiet : undefined}>{formatUpdatedTitle(latestAt, now)}.</p>;
});

function NextTile({ tip, selected, onEnter, onLeave, onActivate }: {
  tip: TipPoolsView; selected: boolean;
  onEnter: TileProps["onEnter"]; onLeave: TileProps["onLeave"]; onActivate: TileProps["onActivate"];
}) {
  const on = tip.pools.filter(p => p.onTip).length;
  const touch = useRef(false);
  return (
    <button
      type="button"
      data-block-height={-1}
      aria-label={tip.height ? `Block ${fmt(tip.height)}: the live templates` : "Waiting for templates"}
      aria-current={selected ? "page" : undefined}
      className={`${s.next} ${selected ? s.sel : ""}`}
      onPointerDown={e => { touch.current = e.pointerType === "touch"; }}
      onMouseEnter={e => onEnter("next", e.currentTarget)}
      onMouseLeave={onLeave}
      onFocus={e => onEnter("next", e.currentTarget)}
      onBlur={onLeave}
      onClick={e => onActivate("next", e.currentTarget, -1, touch.current)}
    >
      <span className={s.h}>{tip.height ? fmt(tip.height) : "…"}<NextTileAge latestAt={tip.latestAt} /></span>
      <span className={s.cnt}>{tip.pools.length > 0 ? `${on}/${tip.pools.length} feeds on tip` : "no templates yet"}</span>
    </button>
  );
}

function coverageLine(c: BlockCreditsView["coverage"]): string {
  const parts = [
    `${fmt(c.provider)} to one template provider`,
    c.several ? `${fmt(c.several)} to several` : "",
    c.matched ? `${fmt(c.matched)} matched with no provider known` : "",
    `${fmt(c.not_matched)} not matched`,
    `${fmt(c.not_collected)} from pools not collected`,
    c.empty ? `${fmt(c.empty)} empty` : "",
    c.pending ? `${fmt(c.pending)} still being matched` : "",
  ].filter(Boolean);
  return `Of the ${fmt(c.total)} blocks in this strip: ${parts.join(", ")}.`;
}

function ProviderText({ credit, pool }: { credit: BlockCredit | undefined; pool: string | null }) {
  if (!credit) return <p>Template provider: loading…</p>;
  const inferred = <span className={s.inf}>inferred</span>;
  switch (credit.state) {
    case "provider":
      return (
        <p>
          Template provider: <b>{credit.providers[0].name}</b>, the one serving {list(credit.providers[0].feeds)} ({inferred}: {list(credit.feeds)}{" "}
          received templates with exactly this block&apos;s transactions).
        </p>
      );
    case "several":
      return (
        <p>
          Template provider: not settled ({inferred}). Templates with exactly this block&apos;s transactions belonged to{" "}
          {credit.providers.length} providers: {credit.providers.map(p => `${p.name} (${list(p.feeds)})`).join("; ")}.
        </p>
      );
    case "matched":
      return <p>Template provider: unknown. {list(credit.feeds)} received exactly this block&apos;s transactions, but no template provider is counted for any matched (feed, pool paid) node in this difficulty epoch.</p>;
    case "not_matched":
      return <p>Template provider: not matched. No feed we collect received a template with this block&apos;s transactions.</p>;
    case "not_collected":
      return <p>Template provider: unknown. No feed we collect received this block&apos;s transactions, and {pool === null || pool.toLowerCase() === "unknown" ? "its pool is unidentified" : <>we collect no templates that pay {pool}</>}.</p>;
    case "empty":
      return <p>An empty block (coinbase only): every empty template matches it, so it can&apos;t tell template providers apart.</p>;
    case "pending":
      return <p>Template provider: not matched yet (the block&apos;s transactions aren&apos;t stored yet).</p>;
  }
}

/** Where to put a popover under (or over) the element: fixed coordinates, inside the window. */
function placeUnder(el: HTMLElement): { left: number; top: number } {
  const r = el.getBoundingClientRect();
  const w = Math.min(340, window.innerWidth - 32);
  const left = Math.max(16, Math.min(r.left, window.innerWidth - w - 16));
  const below = r.bottom + 10;
  return { left, top: below + 220 > window.innerHeight && r.top > 240 ? r.top - 230 : below };
}

export interface CompactStripProps {
  /** A block was chosen: its height, or -1 for the height being mined. */
  onBlockClick?: (height: number) => void;
  /** The height the page shows: -1 for the height being mined (live), null for none. */
  selectedBlockHeight?: number | null;
  /** Shown in front of the blocks instead of the live tile (Home / Table: latest changes, #478). */
  slot?: React.ReactNode;
  /** Taller cubes (Home, #478): height, provider and age on three lines. */
  tall?: boolean;
  /** Nothing in front of the blocks: no live tile, no slot (the Block page, #478). */
  bare?: boolean;
}

export default function CompactBlocksStrip({ onBlockClick, selectedBlockHeight, slot, tall, bare }: CompactStripProps) {
  const around = selectedBlockHeight !== null && selectedBlockHeight !== undefined && selectedBlockHeight > 0 ? selectedBlockHeight : null;
  const { blocks, error, loading, retry, hasOlder, loadOlder, hasNewer, loadNewer } = useRecentBlocks({ around });
  const heights = useMemo(() => blocks.map(b => b.height), [blocks]);
  const { credits, coverage, loading: creditsLoading } = useBlockCredits(heights);
  const tip = useTipPools();
  usePerfGate("blocks-strip", !loading && !creditsLoading);

  // one clock for every age label, ticking once a minute
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  // details: one popover for the strip
  const [pop, setPop] = useState<{ key: string; left: number; top: number; pinned: boolean } | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onEnter = useCallback((key: string, el: HTMLElement) => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setPop(p => (p?.pinned && p.key !== key ? p : { key, ...placeUnder(el), pinned: false }));
  }, []);
  const onLeave = useCallback(() => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setPop(p => (p?.pinned ? p : null)), 120);
  }, []);
  const popRef = useRef<{ key: string; pinned: boolean } | null>(null);
  useEffect(() => { popRef.current = pop; }, [pop]);
  const onActivate = useCallback((key: string, el: HTMLElement, height: number, touch: boolean) => {
    // a first tap shows the details (hover-only on a touch screen otherwise, #349); a second tap opens the block
    if (touch && !(popRef.current?.key === key && popRef.current.pinned)) {
      setPop({ key, ...placeUnder(el), pinned: true });
      return;
    }
    setPop(null);
    onBlockClick?.(height);
  }, [onBlockClick]);

  // a pinned popover closes on a tap elsewhere, Escape, or a scroll
  useEffect(() => {
    if (!pop) return;
    const close = () => setPop(null);
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest(`.${s.pop}`) || t?.closest("[data-block-height]")) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, { passive: true, capture: true });
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, { capture: true });
    };
  }, [pop]);

  // load more at either end
  const scroller = useRef<HTMLDivElement>(null);
  const olderEdge = useRef<HTMLDivElement>(null);
  const newerEdge = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        if (e.target === olderEdge.current) loadOlder();
        else if (e.target === newerEdge.current && root.scrollLeft > 40) loadNewer();
      }
    }, { root, rootMargin: "0px 300px" });
    if (olderEdge.current) io.observe(olderEdge.current);
    if (newerEdge.current) io.observe(newerEdge.current);
    return () => io.disconnect();
  }, [loadOlder, loadNewer, blocks.length]);
  // blocks added on the left (newer ones, a new block) shift the rest right: keep what the viewer looks at in place,
  // unless they're at the start of the strip, where a new block should come into view
  const anchor = useRef<{ top: number | null; width: number }>({ top: null, width: 0 });
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const top = blocks.length ? blocks[0].height : null;
    const prev = anchor.current;
    if (prev.top !== null && top !== null && top > prev.top && root.scrollLeft > 0) {
      root.scrollLeft += root.scrollWidth - prev.width;
    }
    anchor.current = { top, width: root.scrollWidth };
  }, [blocks]);
  // the selected height stays wholly in view right of the sticky live tile (#447): placed when its tile appears and
  // placed again whenever the layout shifts under it (provider names arriving, newer blocks or the load-more edge
  // coming and going, an age label growing, the window resizing), until the reader moves the strip themselves
  const readerMoved = useRef(false);
  const placedFor = useRef<number | null>(null);
  const place = useCallback(() => {
    const root = scroller.current;
    if (!root) return;
    const live = root.querySelector<HTMLElement>(`.${s.nextWrap}`);
    const box = root.getBoundingClientRect();
    const covered = live ? live.getBoundingClientRect().right - box.left : 0;
    // no tile wider than that room (a block with several providers), so a selected one always fits
    root.style.setProperty("--tile-max", `${stripTileMax(covered, root.clientWidth)}px`);
    if (placedFor.current !== around) { placedFor.current = around; readerMoved.current = false; }
    // a pinned popover stays put: moving the strip would close it
    if (around === null || readerMoved.current || popRef.current?.pinned) return;
    const el = root.querySelector<HTMLElement>(`[data-block-height="${around}"]`);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const to = stripScrollFor({
      tileLeft: r.left - box.left + root.scrollLeft, tileWidth: r.width, covered,
      view: root.clientWidth, maxScroll: root.scrollWidth - root.clientWidth,
    });
    if (Math.abs(root.scrollLeft - to) >= 1) root.scrollLeft = to;
  }, [around]);
  useLayoutEffect(place, [place, blocks, hasNewer, hasOlder]);
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const ro = new ResizeObserver(() => place());
    ro.observe(root);
    for (const c of root.children) ro.observe(c);
    const moved = () => { readerMoved.current = true; };
    const opts = { passive: true } as const;
    root.addEventListener("pointerdown", moved, opts);
    root.addEventListener("touchstart", moved, opts);
    root.addEventListener("wheel", moved, opts);
    root.addEventListener("keydown", moved);
    return () => {
      ro.disconnect();
      root.removeEventListener("pointerdown", moved);
      root.removeEventListener("touchstart", moved);
      root.removeEventListener("wheel", moved);
      root.removeEventListener("keydown", moved);
    };
  }, [place, blocks]);
  useEffect(() => {
    if (around === null && scroller.current) scroller.current.scrollLeft = 0;
  }, [around]);

  const popBlock = pop && pop.key !== "next" ? blocks.find(b => String(b.height) === pop.key) : undefined;
  const selectedNext = selectedBlockHeight === -1;

  return (
    <div className={`${s.strip} ${tall ? s.tall : ""} font-ui`} data-testid="blocks-container">
      <div ref={scroller} className={s.scroller}>
        {!bare && (
          <div className={`${s.nextWrap} ${slot ? s.slotWrap : ""}`}>
            {slot ?? <NextTile tip={tip} selected={selectedNext} onEnter={onEnter} onLeave={onLeave} onActivate={onActivate} />}
            <span className={s.sep} aria-hidden="true" />
          </div>
        )}
        {hasNewer && <div ref={newerEdge} className={s.edge} aria-hidden="true" />}
        {blocks.map(b => (
          <BlockTile key={b.height} block={b} credit={credits.get(b.height)} selected={b.height === selectedBlockHeight}
            age={ageLabel(b.timestamp, now)} tall={tall} onEnter={onEnter} onLeave={onLeave} onActivate={onActivate} />
        ))}
        {error && (
          <span className={s.note} role="alert">
            {error}; trying again shortly{" "}
            <button type="button" className={s.retry} onClick={retry}>Retry</button>
          </span>
        )}
        {!error && loading && blocks.length === 0 && <span className={s.note}>Loading blocks…</span>}
        {hasOlder && blocks.length > 0 && <div ref={olderEdge} className={s.edge} aria-hidden="true" />}
      </div>

      {pop && (
        <div className={s.pop} style={{ left: pop.left, top: pop.top }} role="tooltip"
          onMouseEnter={() => leaveTimer.current && clearTimeout(leaveTimer.current)} onMouseLeave={onLeave}>
          {pop.key === "next" ? (
            <>
              <h3>{tip.height ? `${fmt(tip.height)} · live templates` : "Waiting for templates"}</h3>
              {tip.pools.length > 0 && tip.height !== null && (
                <p>
                  {tip.pools.filter(p => p.onTip).length} of {tip.pools.length} feeds are building on {fmt(tip.height - 1)}, the tip.
                  {tip.pools.some(p => !p.onTip) && <> Not yet: {list(tip.pools.filter(p => !p.onTip).map(p => p.pool))}.</>}
                </p>
              )}
              <NextPopoverUpdated latestAt={tip.latestAt} />
              {pop.pinned && <p className={s.meta}><button type="button" className={s.link} onClick={() => { setPop(null); onBlockClick?.(-1); }}>Show the live templates →</button></p>}
            </>
          ) : popBlock ? (
            <>
              <h3>
                Block {fmt(popBlock.height)}
              </h3>
              <p>Mined by {popBlock.mining_pool?.name ?? "an unidentified pool"}, {ageLabel(popBlock.timestamp, now) === "now" ? "just now" : `${ageLabel(popBlock.timestamp, now)} ago`}.
                {popBlock.mining_pool?.datum_template_creator && <> Template creator (DATUM): {popBlock.mining_pool.datum_template_creator}.</>}
                {!popBlock.mining_pool?.datum_template_creator && popBlock.mining_pool?.datum_gateway_default && <> Built by a miner (DATUM default tag &quot;{popBlock.mining_pool.datum_gateway_default}&quot;).</>}
              </p>
              <ProviderText credit={credits.get(popBlock.height)} pool={popBlock.mining_pool?.name ?? null} />
              {(popBlock.analysis?.flags ?? []).map((f, i) => <p key={`${f.key}-${i}`}><span className={s.flag}>!</span> {f.icon === "fork" ? "Different previous block hash detected" : f.title ?? f.key}</p>)}
              {(popBlock.stale_siblings ?? []).map(x => (
                <p key={x.block_hash}>
                  Also found at this height, now stale: {x.pool ?? "?"} <span className={s.mono}>{x.block_hash.slice(0, 4)}…{x.block_hash.slice(-8)}</span>.{" "}
                  <button type="button" className={s.link} onClick={() => { setPop(null); onBlockClick?.(popBlock.height + 1); }}>Templates on it at {fmt(popBlock.height + 1)} →</button>
                </p>
              ))}
              <p className={s.meta}>
                {coverage.total > 0 && coverageLine(coverage)} <a href={METHODOLOGY} target="_blank" rel="noreferrer">How a block is credited</a>
                {pop.pinned && <><br /><button type="button" className={s.link} onClick={() => { setPop(null); onBlockClick?.(popBlock.height); }}>Open block {fmt(popBlock.height)} →</button></>}
              </p>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
