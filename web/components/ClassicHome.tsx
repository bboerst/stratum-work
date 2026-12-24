"use client";
import React, { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import TableChain from "./redesign/home/TableChain";
import RealtimeTable from "./RealtimeTable";
import RealtimeTableMenu from "./RealtimeTableMenu";
import { useBlocks } from "../lib/BlocksContext";
import { useSelectedTemplate } from "../lib/SelectedTemplateContext";
import { usePerfGate } from "../lib/perfReady";

/**
 * The Table visual (/table): the chain strip with latest changes, the realtime templates table and its controls (#478).
 */
export default function ClassicHome() {
  usePerfGate("table-page", true, { page: true });
  const router = useRouter();
  const [paused, setPaused] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const { resetBlocksState } = useBlocks();
  const { setSelectedTemplate } = useSelectedTemplate();

  const hasResetRef = useRef(false);

  useEffect(() => {
    if (!hasResetRef.current) {
      resetBlocksState();
      setSelectedTemplate(null);
      hasResetRef.current = true;
    }
  }, [resetBlocksState, setSelectedTemplate]);

  const handleBlockClick = (height: number) => {
    if (height === -1) {
      setSelectedTemplate(null);
      return;
    }
    if (height > 0) {
      router.push(`/height/${height}`);
    }
  };

  return (
    <main className="bg-transparent flex flex-col">
      {/* The block strip picks the height; this page's own controls sit beside it (below it on a phone) (#386) */}
      <header className="p-4 shrink-0 flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
        <div className="min-w-0 md:flex-1">
          <TableChain onBlockClick={handleBlockClick} />
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 sm:gap-3">
          <RealtimeTableMenu
            paused={paused}
            setPaused={setPaused}
            showSettings={showSettings}
            setShowSettings={setShowSettings}
            selectedBlockHeight={-1}
          />
        </div>
      </header>

      <div className="flex flex-1 items-start">
        <div className="flex-1 min-w-0">
          <RealtimeTable
            paused={paused}
            showSettings={showSettings}
            onShowSettingsChange={setShowSettings}
            filterBlockHeight={-1}
          />
        </div>
      </div>
    </main>
  );
}