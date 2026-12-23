"use client";
import React, { useState } from "react";
import { useParams, useRouter } from "next/navigation";
import RealtimeTable from "@/components/RealtimeTable";
import BlocksStrip from "@/components/BlocksStrip";
import RealtimeTableMenu from "@/components/RealtimeTableMenu";
import { useBlocks } from "@/lib/BlocksContext";
import { selectedTemplateForHeight, useSelectedTemplate } from "@/lib/SelectedTemplateContext";
import BlockTemplateCard from "@/components/BlockTemplateCard";
import HistoricalChartWrapper from "@/components/HistoricalChartWrapper";
import HistoricalPoolTiming from "@/components/HistoricalPoolTiming";
import CollapsibleRow from "@/components/CollapsibleRow";
import AnalyticsPanel from "@/components/AnalyticsPanel";
import BlockWinningTemplate from "@/components/BlockWinningTemplate";
import { showDetailsOnPhone } from "@/lib/showDetailsOnPhone";
import dynamic from "next/dynamic";
import { useRedesign } from "@/lib/RedesignContext";

// With ENABLE_REDESIGN on, the redesign's Block page (#459). Its code loads only when it renders, so with the setting
// off nothing changes (ClassicHeightPage, below, is today's page).
const RedesignBlockPage = dynamic(() => import("@/components/redesign/BlockPage"));

export default function HeightPage() {
  const params = useParams();
  const heightParam = params.height as string;
  const blockHeight = heightParam ? parseInt(heightParam, 10) : null;
  const redesign = useRedesign();
  if (redesign && blockHeight !== null && blockHeight > 0) return <RedesignBlockPage key={blockHeight} height={blockHeight} />;
  return <ClassicHeightPage blockHeight={blockHeight} />;
}

function ClassicHeightPage({ blockHeight }: { blockHeight: number | null }) {
  const router = useRouter();
  
  const [paused, setPaused] = useState(true); // Start paused when viewing historical data
  const [showSettings, setShowSettings] = useState(false);
  const { resetBlocksState } = useBlocks();
  const { selectedTemplate, setSelectedTemplate } = useSelectedTemplate();
  const activeTemplate = selectedTemplateForHeight(selectedTemplate, blockHeight);
  

  // Handle block click
  const handleBlockClick = (height: number) => {
    // Special case for the being-mined block (height -1)
    if (height === -1) {
      // Clear any selected template when switching to realtime view
      setSelectedTemplate(null);
      // Reset blocks state before navigating
      resetBlocksState();
      // Navigate to the root URL for the being-mined block using client-side navigation
      router.push('/');
      return;
    }
    
    // Regular case for historical blocks
    if (height > 0) {
      // Use Next.js router for client-side navigation
      router.push(`/height/${height}`);
    }
  };

  return (
    <main className="bg-transparent flex flex-col">
      {/* The block strip picks the height; this page's own controls sit beside it (below it on a phone) (#386) */}
      <header className="p-4 shrink-0 flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
        <div className="min-w-0 md:flex-1">
          <BlocksStrip
            onBlockClick={handleBlockClick}
            selectedBlockHeight={blockHeight}
            key={`blocks-with-height-${blockHeight}`} // Add a key to force re-render when height changes
          />
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 sm:gap-3">
          <RealtimeTableMenu
            paused={paused}
            setPaused={setPaused}
            showSettings={showSettings}
            setShowSettings={setShowSettings}
            selectedBlockHeight={blockHeight}
          />
        </div>
      </header>
      
      {/* One scrolling model (#391): the page scrolls, the table scrolls only sideways when it's wider than the
          screen, and on wider screens the template details panel stays in view beside it (sticky). */}
      <div className="flex flex-1 items-start">
        {/* Main Content */}
        {/* A past height has no Analytics Panel, so this page never hides the table for one: the panel's open state
            belongs to the live view and is ignored here (#387). A phone hides the column only for the selected
            template's details. */}
        <div className={`flex-1 min-w-0 ${activeTemplate ? "max-md:hidden" : ""}`}>
          {blockHeight !== null && blockHeight > 0 && (
            <div className="px-4">
              <CollapsibleRow title="Findings" defaultExpanded={true}>
                <AnalyticsPanel height={blockHeight} />
              </CollapsibleRow>
            </div>
          )}
          {blockHeight !== null && blockHeight > 0 && (
            <div className="px-4">
              <CollapsibleRow title="Winning template" defaultExpanded={true}>
                <BlockWinningTemplate height={blockHeight} />
              </CollapsibleRow>
            </div>
          )}
          {blockHeight !== null && blockHeight > 0 && (
            <div className="px-4">
              <CollapsibleRow title="Time to First Template" defaultExpanded={true}>
                <HistoricalPoolTiming blockHeight={blockHeight} />
              </CollapsibleRow>
            </div>
          )}
          
          {blockHeight !== null && blockHeight > 0 && (
            <div className="px-4">
              <CollapsibleRow title="Timing Plots" defaultExpanded={false}>
                <div className="h-[210px]">
                  <HistoricalChartWrapper blockHeight={blockHeight} />
                </div>
              </CollapsibleRow>
            </div>
          )}
      
          <RealtimeTable 
            paused={paused}
            showSettings={showSettings}
            onShowSettingsChange={setShowSettings}
            filterBlockHeight={blockHeight ?? undefined}
          />
        </div>
        
        {/* Selected Template Panel */}
        {activeTemplate && (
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
              <BlockTemplateCard latestMessage={activeTemplate} />
            </div>
          </div>
        )}
        
      </div>
    </main>
  );
} 