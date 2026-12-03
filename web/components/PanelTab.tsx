"use client";

import React from "react";
import { BarChartIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useVisualization } from "./VisualizationContext";

/** On wider screens, the side panel (timing chart and findings) opens and closes from a tab on its edge, so the
 *  page's controls aren't mistaken for navigation (#386). A phone uses the toolbar button instead. */
export default function PanelTab() {
  const { isPanelVisible, togglePanelVisibility } = useVisualization();
  const label = isPanelVisible ? "Hide the side panel" : "Show the side panel (timing and findings)";
  return (
    <div className="sticky top-0 z-20 hidden w-6 shrink-0 justify-center pt-1 md:flex">
      <button
        type="button"
        onClick={togglePanelVisibility}
        aria-label={label}
        aria-expanded={isPanelVisible}
        title={label}
        className="flex h-14 w-5 flex-col items-center justify-center gap-1 rounded-md border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <BarChartIcon className="h-3.5 w-3.5" />
        {isPanelVisible ? <ChevronRightIcon className="h-3.5 w-3.5" /> : <ChevronLeftIcon className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
