"use client";

import { useStreamStatus } from "@/lib/DataStreamContext";
import RealtimeTable from "@/components/RealtimeTable";
import PauseButton from "@/components/ui/PauseButton";
import { useState } from "react";
import { Settings2 } from "lucide-react";
import { useRedesign } from "@/lib/RedesignContext";
import ClassicHome from "@/components/ClassicHome";

// With ENABLE_REDESIGN on, /table is today's Home (the realtime table and its panels) under the redesign's blocks
// strip, since `/` is the redesign's Home (#478); off, the bare table as before.
export default function TablePage() {
  return (
    <>
      <h1 className="sr-only">Live templates table</h1>
      {useRedesign() ? <ClassicHome redesignStrip /> : <BareTable />}
    </>
  );
}

function BareTable() {
  const [showSettings, setShowSettings] = useState(false);
  const { paused, setPaused } = useStreamStatus();

  return (
    <main className="flex min-h-screen flex-col p-4">
      <div className="container mx-auto">
        <div className="flex justify-between items-center mb-4">
          <div className="flex gap-2">
            <PauseButton paused={paused} setPaused={setPaused} />
          </div>
          <button
            className="p-2 rounded-sm hover:bg-gray-200 dark:hover:bg-gray-700"
            onClick={() => setShowSettings(!showSettings)}
          >
            <Settings2 className="h-6 w-6" />
          </button>
        </div>
        <RealtimeTable
          paused={paused}
          showSettings={showSettings}
          onShowSettingsChange={setShowSettings}
        />
      </div>
    </main>
  );
} 