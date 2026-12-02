"use client";

import { useState } from "react";
import InfraLatencyChart from "@/components/InfraLatencyChart";
import InfraPageControls from "@/components/InfraPageControls";
import { DEFAULT_INFRA_LATENCY_WINDOW_SECONDS } from "@/components/infraMetricsConfig";
import { useStreamStatus } from "@/lib/DataStreamContext";

export default function InfraPage() {
  const { paused, setPaused } = useStreamStatus();
  const [timeWindow, setTimeWindow] = useState(DEFAULT_INFRA_LATENCY_WINDOW_SECONDS);
  const [showLabels, setShowLabels] = useState(true);

  return (
    <main className="flex h-[calc(100vh-4rem)] w-full flex-col gap-2 p-4">
      <div className="flex shrink-0 items-center justify-end gap-2 sm:gap-3">
        <InfraPageControls
          paused={paused}
          setPaused={setPaused}
          timeWindow={timeWindow}
          setTimeWindow={setTimeWindow}
          showLabels={showLabels}
          setShowLabels={setShowLabels}
        />
      </div>
      <div className="min-h-0 flex-1">
        <InfraLatencyChart
          paused={paused}
          timeWindow={timeWindow}
          showLabels={showLabels}
        />
      </div>
    </main>
  );
}
