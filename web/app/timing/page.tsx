"use client";

import { useState } from "react";
import RealtimeChart from "@/components/RealtimeChart";
import TimingPageControls from "@/components/TimingPageControls";
import LiveBlocksStrip from "@/components/LiveBlocksStrip";
import { usePerfGate } from "@/lib/perfReady";

export default function TimingPage() {
  usePerfGate("timing-page", true, { page: true });
  const [paused, setPaused] = useState(false);
  const [timeWindow, setTimeWindow] = useState(90);
  const [showLabels, setShowLabels] = useState(false);
  const [sortByTimeReceived, setSortByTimeReceived] = useState(true);

  return (
    <main className="flex h-[calc(100vh-4rem)] w-full flex-col gap-2 p-4">
      <h1 className="sr-only">Timing</h1>
      {/* The block strip shows where the chain is (#389); this page's controls sit beside it (below it on a phone) (#386) */}
      <header className="flex shrink-0 flex-col gap-2 md:flex-row md:items-center md:gap-4">
        <div className="min-w-0 md:flex-1">
          <LiveBlocksStrip />
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 sm:gap-3">
          <TimingPageControls
            paused={paused}
            setPaused={setPaused}
            timeWindow={timeWindow}
            setTimeWindow={setTimeWindow}
            showLabels={showLabels}
            setShowLabels={setShowLabels}
            sortByTimeReceived={sortByTimeReceived}
            setSortByTimeReceived={setSortByTimeReceived}
          />
        </div>
      </header>
      <div className="min-h-0 flex-1">
        <RealtimeChart
          paused={paused}
          timeWindow={timeWindow}
          hideHeader={true} // the page's own controls replace the chart's title and options
          showLabels={showLabels}
          showPoolNames={true} // Show pool names column on the right
          sortByTimeReceived={sortByTimeReceived}
        />
      </div>
    </main>
  );
}