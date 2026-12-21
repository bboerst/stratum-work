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

// The redesign's Home (#478; mockup docs/design/redesign/home-simple-2.html), shown instead of today's with
// ENABLE_REDESIGN on (app/page.tsx). Top to bottom: the chain (taller cubes) with "latest changes" in front of it; then
// the Template providers tile above the live table on the left, and the Forks tile, as tall as both, on the right. On
// a phone: the latest changes above the chain, then providers, the table as two-line rows, forks last. Data only
// through visuals/framework/data.ts.

export default function RedesignHome() {
  const router = useRouter();
  const [paused, setPaused] = useState(false);
  const { rows, height, loading } = useLiveTemplateRows({ paused });
  const { shares, byFeed } = useFeedShares();
  const providers = useTemplateProviders();
  const changes = useTemplateChanges();
  const left = useRef<HTMLDivElement>(null);
  const onBlockClick = useCallback((h: number) => { if (h > 0) router.push(`/height/${h}`); }, [router]);
  const onPause = useCallback(() => setPaused(p => !p), []);
  const columns = providers.data?.columns ?? null;
  const slot = <ChangeFeed height={height} events={changes} />;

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
          <PoolTable rows={rows} height={height} loading={loading} shares={shares} byFeed={byFeed} paused={paused} onPause={onPause} changes={changes} />
        </div>
        <ForksTile columns={columns} byFeed={byFeed} matchRef={left} />
      </div>
    </main>
  );
}
