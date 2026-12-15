"use client";
import React, { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import BlocksStrip from "./BlocksStrip";
import RealtimeTable from "./RealtimeTable";
import RealtimeTableMenu from "./RealtimeTableMenu";
import { useBlocks } from "../lib/BlocksContext";
import { useVisualization } from "./VisualizationContext";
import { useSelectedTemplate } from "../lib/SelectedTemplateContext";
import VisualizationPanel from "./VisualizationPanel";
import PanelTab from "./PanelTab";
import BlockTemplateCard from "./BlockTemplateCard";
import { showDetailsOnPhone } from "@/lib/showDetailsOnPhone";

// The redesign's blocks strip (tall cubes) with Home's "latest changes" in front (#478), loaded only where it renders:
// /table with ENABLE_REDESIGN on.
const RedesignChain = dynamic(() => import("./redesign/home/TableChain"));

/**
 * Today's Home: the blocks strip, the realtime table and its panels. `/` shows it with ENABLE_REDESIGN off; with it on,
 * `/` is the redesign's Home and this page lives on at /table, with the redesign's chain on top and no analytics side
 * panel (#478).
 */
export default function ClassicHome({ redesignStrip = false }: { redesignStrip?: boolean }) {
  const router = useRouter();
  const [selectedBlock, setSelectedBlock] = useState<number | null>(-1);
  const [paused, setPaused] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const { resetBlocksState } = useBlocks();
  const { isPanelVisible } = useVisualization();
  const { selectedTemplate, setSelectedTemplate } = useSelectedTemplate();
  
  // Use a ref to track if we've already reset the state to avoid infinite loops
  const hasResetRef = useRef(false);

  // Reset blocks state and set selectedBlock to -1 when the home page is mounted
  // But only do it once to avoid infinite loops
  useEffect(() => {
    if (!hasResetRef.current) {
      resetBlocksState();
      setSelectedBlock(-1);
      hasResetRef.current = true;
    }
  }, [resetBlocksState]);

  // Clear selected template when switching to realtime mode
  useEffect(() => {
    if (selectedBlock === -1) {
      setSelectedTemplate(null);
    }
  }, [selectedBlock, setSelectedTemplate]);

  // Handle block click
  const handleBlockClick = (height: number) => {
    // Special case for the being-mined block (height -1)
    if (height === -1) {
      // Clear any selected template when switching to realtime view
      setSelectedTemplate(null);
      // Just update the selected block for the being-mined block
      // We don't need to reset the state again here since we're already on the home page
      setSelectedBlock(height);
      return;
    }
    
    // For historical blocks, navigate to the height page using client-side navigation
    if (height > 0) {
      router.push(`/height/${height}`);
    }
  };

  const detailsOpen = Boolean(selectedTemplate && selectedBlock !== null && selectedBlock !== -1);

  return (
    <main className="bg-transparent flex flex-col">
      {/* The block strip picks the height; this page's own controls sit beside it (below it on a phone) (#386) */}
      <header className="p-4 shrink-0 flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
        <div className="min-w-0 md:flex-1">
          {redesignStrip ? (
            <RedesignChain onBlockClick={handleBlockClick} />
          ) : (
            <BlocksStrip
              onBlockClick={handleBlockClick}
              selectedBlockHeight={selectedBlock}
              key="blocks-home-page" // Add a key to ensure proper rendering
            />
          )}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 sm:gap-3">
          <RealtimeTableMenu
            paused={paused}
            setPaused={setPaused}
            showSettings={showSettings}
            setShowSettings={setShowSettings}
            selectedBlockHeight={selectedBlock}
          />
        </div>
      </header>
      
      {/* One scrolling model (#391): the page scrolls, the table scrolls only sideways when it's wider than the
          screen, and on wider screens the side panels stay in view beside it (sticky). */}
      <div className="flex flex-1 items-start">
        {/* Main Content */}
        {/* On a phone an open panel takes the full width in place of the table (its toggle switches back). */}
        <div className={`flex-1 min-w-0 ${(isPanelVisible && !redesignStrip) || detailsOpen ? "max-md:hidden" : ""}`}>
          <RealtimeTable 
            paused={paused}
            showSettings={showSettings}
            onShowSettingsChange={setShowSettings}
            filterBlockHeight={selectedBlock ?? undefined}
          />
        </div>
        
        {/* Selected Template Panel - only show for historical data */}
        {detailsOpen && selectedTemplate && (
          <div ref={showDetailsOnPhone} className="w-full md:w-[600px] shrink-0 md:border-l border-border bg-background md:sticky md:top-0 md:h-[calc(100dvh-10rem)] md:min-h-96 md:overflow-y-auto">
            <div className="p-4">
              <div className="flex justify-between items-center mb-4">
                <h2 className="text-lg font-semibold">Selected Template Details</h2>
                <button 
                  onClick={() => setSelectedTemplate(null)}
                  className="text-gray-500 hover:text-gray-700 text-xl font-bold w-6 h-6 flex items-center justify-center"
                  title="Close"
                >
                  ×
                </button>
              </div>
              <BlockTemplateCard latestMessage={selectedTemplate} />
            </div>
          </div>
        )}
        
        {!detailsOpen && !redesignStrip && <PanelTab />}

        {/* Visualization Panel */}
        {isPanelVisible && !redesignStrip && (
          <div className={detailsOpen ? "contents max-md:hidden" : "contents"}>
          <VisualizationPanel 
            paused={paused}
            filterBlockHeight={selectedBlock ?? undefined}
          />
          </div>
        )}
      </div>
    </main>
  );
}