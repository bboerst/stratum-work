"use client";

import React, { memo, useCallback, useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { epochPath } from "@/lib/providersPage";
import type { GroupColumn } from "@/lib/templateProviders";
import { providerChart } from "@/lib/homeProviders";
import ProvidersChart, { PROVIDERS_CHART_MIN_H, PROVIDERS_CHART_MIN_W, useBox } from "../ProvidersChart";
import { usePerfGate } from "@/lib/perfReady";
import s from "./Home.module.css";

// The Template providers tile on the redesign's Home (#478): one stacked bar per difficulty epoch since the data
// starts (lib/homeProviders.ts), each provider in its own fixed colour, blocks whose template we didn't collect
// hatched in the colour of the pool they paid, a dashed 50% line, and the fewest modelled operators above half written where
// it changes. Details in the hover; a click opens that epoch on the Template providers page. The chart is ../ProvidersChart.tsx, which the Template providers page draws too.

function ProvidersTile({ columns, error }: { columns: readonly GroupColumn[] | null; error: string | null }) {
  const { ref: boxRef, w: boxW, h: boxH } = useBox<HTMLDivElement>();
  const chart = useMemo(() => (columns ? providerChart(columns) : null), [columns]);
  const chartReady =
    (columns !== null || error !== null) &&
    (!chart || chart.columns.length === 0 || (boxW >= PROVIDERS_CHART_MIN_W && boxH >= PROVIDERS_CHART_MIN_H));
  usePerfGate("providers-tile", chartReady);
  const router = useRouter();
  // a click on an epoch's bar opens the Template providers page with that epoch selected
  const open = useCallback((first: number) => router.push(epochPath(first)), [router]);
  return (
    <section className={`${s.card} ${s.providers}`} aria-label="Template providers">
      <div className={s.cardHead}>
        <Link href="/providers" className={s.cardHeadLink} title="Open Template providers">
          <h2>Template providers</h2>
          <span className={s.more} aria-hidden="true">›</span>
        </Link>
      </div>
      <div className={s.chartBox} ref={boxRef}>
        {chart ? <ProvidersChart chart={chart} w={boxW} h={boxH} onPick={open} />
          : <p className={s.note}>{error ?? "Loading template providers…"}</p>}
      </div>
    </section>
  );
}

export default memo(ProvidersTile);
