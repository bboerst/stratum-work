"use client";

import { useState } from "react";
import RealtimeChart from "@/components/RealtimeChart";
import TimingPageControls from "@/components/TimingPageControls";

export default function TimingPage() {
  const [paused, setPaused] = useState(false);
  const [timeWindow, setTimeWindow] = useState(90);
  const [showLabels, setShowLabels] = useState(false);
  const [sortByTimeReceived, setSortByTimeReceived] = useState(true);

  return (
    <main className="flex h-[calc(100vh-4rem)] w-full flex-col gap-2 p-4">
      {/* This page's controls, on the page rather than in the top bar (#386) */}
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