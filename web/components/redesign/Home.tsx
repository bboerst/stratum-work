"use client";

import React, { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import CompactBlocksStrip from "./BlocksStrip";
import ChangeFeed from "./home/ChangeFeed";
import ProvidersTile from "./home/ProvidersTile";
import ForksTile from "./home/ForksTile";
import PoolTable from "./home/PoolTable";
import { useFeedShares, useLiveTemplateRows, usePoolAddressesState, useTemplateChanges, useTemplateProviders } from "@/visuals/framework/data";
import { usePerfGate } from "@/lib/perfReady";
import s from "./home/Home.module.css";

// Home (#478; mockup docs/design/redesign/home-simple-2.html). Top to bottom: the chain (taller cubes) with "latest
// changes" in front of it; then the Template providers tile above the live table on the left, and the Forks tile, as
// tall as both, on the right. On a phone: the latest changes above the chain, then providers, the table as two-line
// rows, forks last. Data only through visuals/framework/data.ts.

export default function RedesignHome() {
  const router = useRouter();
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const paused = pausedAt !== null;
  const { rows, height, loading, settled, latestAt } = useLiveTemplateRows({ paused });
  const { shares, byFeed, error: sharesError } = useFeedShares();
  const { settled: addressesSettled } = usePoolAddressesState();
  const providers = useTemplateProviders();
  const changes = useTemplateChanges();
  const providersSettled = providers.data !== null || providers.missing || providers.error !== null;
  const sharesSettled = shares !== null || sharesError !== null;
  usePerfGate("home", settled && providersSettled && sharesSettled && addressesSettled, { page: true });
  const left = useRef<HTMLDivElement>(null);
  const onBlockClick = useCallback((h: number) => { if (h > 0) router.push(`/height/${h}`); }, [router]);
  const onPause = useCallback(() => {
    const now = Date.now();
    setPausedAt(cur => (cur === null ? now : null));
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
          <PoolTable rows={rows} height={height} loading={loading} shares={shares} byFeed={byFeed} pausedAt={pausedAt} onPause={onPause} changes={changes} />
        </div>
        <ForksTile columns={columns} byFeed={byFeed} matchRef={left} />
      </div>
    </main>
  );
}
