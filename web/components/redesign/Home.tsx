"use client";

import React, { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import CompactBlocksStrip from "./BlocksStrip";
import ChangeFeed from "./home/ChangeFeed";
import ProvidersTile from "./home/ProvidersTile";
import ForksTile from "./home/ForksTile";
import PoolTable from "./home/PoolTable";
import { useFeedShares, useLiveTemplateRows, useTemplateChanges, useTemplateProviders } from "@/visuals/framework/data";
import s from "./home/Home.module.css";

// Home (#478; mockup docs/design/redesign/home-simple-2.html). Top to bottom: the chain (taller cubes) with "latest
// changes" in front of it; then the Template providers tile above the live table on the left, and the Forks tile, as
// tall as both, on the right. On a phone: the latest changes above the chain, then providers, the table as two-line
// rows, forks last. Data only through visuals/framework/data.ts.

export default function RedesignHome() {
  const router = useRouter();
  const [pauseState, setPauseState] = useState<{ paused: boolean; at: number | null }>({ paused: false, at: null });
  const { paused, at: pausedAt } = pauseState;
  const { rows, height, loading, latestAt } = useLiveTemplateRows({ paused });
  const { shares, byFeed } = useFeedShares();
  const providers = useTemplateProviders();
  const changes = useTemplateChanges();
  const left = useRef<HTMLDivElement>(null);
  const onBlockClick = useCallback((h: number) => { if (h > 0) router.push(`/height/${h}`); }, [router]);
  const onPause = useCallback(() => {
    const now = Date.now();
    setPauseState(cur => (cur.paused ? { paused: false, at: null } : { paused: true, at: now }));
  }, []);
  const columns = providers.data?.columns ?? null;
  const slot = <ChangeFeed height={height} events={changes} latestAt={latestAt} />;

  return (
    <main className={`${s.page} font-ui text-sw-text`}>
      <h1 className="sr-only">stratum.work — Bitcoin mining pool templates</h1>
      <div className={s.phoneSlot}>{slot}</div>
      <div className={s.chain}>
        <CompactBlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={-1} slot={slot} tall />
      </div>
      <div className={s.main}>
        <div className={s.left} ref={left}>
          <ProvidersTile columns={columns} error={providers.missing ? "No template providers counted here" : providers.error} />
          <PoolTable rows={rows} height={height} loading={loading} shares={shares} byFeed={byFeed} paused={paused} pausedAt={pausedAt} onPause={onPause} changes={changes} />
        </div>
        <ForksTile columns={columns} byFeed={byFeed} matchRef={left} />
      </div>
    </main>
  );
}
