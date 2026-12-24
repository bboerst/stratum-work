"use client";

import React, { useRef, useState, useEffect, useMemo } from 'react';
import { StreamData, StreamDataType, StratumV1Data, BaseStreamData } from '@/lib/types';
import { useSankeyColors } from '@/hooks/useSankeyColors';
import { sankeyDataProcessor } from '@/lib/sankeyDataProcessor';
import { getBranchColor } from '@/utils/sankeyColors';
import { useTheme } from 'next-themes';
import { useRenderDiagram } from "@/hooks/useRenderDiagram";
import SankeyTooltip, { TooltipData } from './sankey/SankeyTooltip';
import SankeyStates from './sankey/SankeyStates';

import { useSankeyControls } from '@/hooks/useSankeyControls';
import { usePerfGateHandle } from '@/lib/perfReady';

/** Minimum time between two full re-renders of the diagram. */
const RENDER_INTERVAL_MS = 500;
/** Minimum diagram width so all 14 Merkle columns stay legible on narrow screens (scrolls horizontally on phones). */
const MIN_DIAGRAM_WIDTH = 900;

interface SankeyDiagramProps {
  height: number;
  data?: StreamData[]; // StreamData array (will extract StratumV1Data internally)
  showLabels?: boolean;
  onDataRendered?: (nodeCount: number, linkCount: number) => void;
  /** True once history prefill has settled so the perf readiness gate waits for the post-prefill SVG draw (#362). */
  prefillReady?: boolean;
}

export default function SankeyDiagram({ 
  height,
  data = [], 
  showLabels = false,
  onDataRendered,
  prefillReady = true,
}: SankeyDiagramProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(1000); 
  const [tooltipData, setTooltipData] = useState<TooltipData>(null);
  const [tooltipPosition, setTooltipPosition] = useState<{ x: number; y: number } | null>(null);
  
  // Use our custom hooks
  const colors = useSankeyColors();
  const { 
    error, 
    setError, 
    isConnected, 
    paused, 
    stratumV1Data 
  } = useSankeyControls({ data });
  
  // Access theme for conditional rendering if needed
  const { theme } = useTheme();
  
  // Extract StratumV1Data from StreamData (handle type conversion at component boundary)
  const extractedStratumV1Data = useMemo(() => {
    if (data && data.length > 0) {
      // Extract StratumV1Data from provided StreamData
      return data
        .filter((item): item is BaseStreamData & { type: StreamDataType.STRATUM_V1, data: StratumV1Data } => 
          item.type === StreamDataType.STRATUM_V1
        )
        .map(item => item.data);
    }
    return [];
  }, [data]);
  
  // Auto-detect data source: use static data prop if provided, otherwise live EventSource data  
  const actualStratumV1Data = extractedStratumV1Data.length > 0 ? extractedStratumV1Data : stratumV1Data;
  
  // Update width when container size changes
  useEffect(() => {
    if (!containerRef.current) return;
    
    const updateWidth = () => {
      if (containerRef.current) {
        const newWidth = Math.max(MIN_DIAGRAM_WIDTH, containerRef.current.clientWidth);
        setWidth(newWidth);
      }
    };
    
    // Initial width
    updateWidth();
    
    // Add resize listener
    window.addEventListener('resize', updateWidth);
    
    // Cleanup
    return () => {
      window.removeEventListener('resize', updateWidth);
    };
  }, []);
 
  // Use the custom hook for rendering
  const renderDiagram = useRenderDiagram({
    svgRef,
    containerRef,
    width,
    height,
    colors,
    theme,
    showLabels,
    onDataRendered,
    setTooltipData,
    setTooltipPosition,
    setError,
    sankeyDataProcessor,
    getBranchColor
  });
  
  // The diagram depends only on which merkle branches each pool's latest template has. Most new templates keep
  // them (a new job id or ntime), so re-rendering on every update rebuilt the whole SVG for nothing: re-render only
  // when this structure changes (perf harness, #157).
  const structureKey = useMemo(
    () =>
      actualStratumV1Data
        .map((d: StratumV1Data) => `${d.pool_name}\u0000${(d.merkle_branches ?? []).join(",")}`)
        .sort()
        .join("\n"),
    [actualStratumV1Data]
  );

  const setSankeyPerfReady = usePerfGateHandle("sankey-diagram");
  // Each render rebuilds the whole SVG, so when the structure changes in quick succession (a new block: every pool
  // sends new work within a second) renders are coalesced: at most one per RENDER_INTERVAL_MS, always the latest.
  const lastRenderRef = useRef(0);
  const pendingRenderRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (structureKey === "") {
      if (prefillReady) setSankeyPerfReady(true);
      return;
    }
    const run = () => {
      pendingRenderRef.current = null;
      lastRenderRef.current = performance.now();
      // Clear tooltips when any major state changes to prevent stale tooltips
      setTooltipData(null);
      setTooltipPosition(null);
      renderDiagram();
      if (prefillReady) setSankeyPerfReady(true);
    };
    if (pendingRenderRef.current) clearTimeout(pendingRenderRef.current);
    const wait = RENDER_INTERVAL_MS - (performance.now() - lastRenderRef.current);
    if (wait <= 0) run();
    else pendingRenderRef.current = setTimeout(run, wait);
  }, [structureKey, paused, showLabels, colors, renderDiagram, prefillReady, setSankeyPerfReady]);
  useEffect(() => () => {
    if (pendingRenderRef.current) clearTimeout(pendingRenderRef.current);
  }, []);
  
  return (
    <div 
      ref={containerRef} 
      data-sankey-panel
      className="w-full h-full relative bg-white dark:bg-gray-900 rounded-lg overflow-x-auto overflow-y-hidden"
      style={{ height: `${height}px` }} 
    >
      {/* Handle error, empty, and connection states */}
      <SankeyStates
        error={error}
        isConnected={isConnected}
        hasData={actualStratumV1Data.length > 0}
        svgRef={svgRef}
        width={width}
        height={height}
        colors={colors}
      />
      
      <svg 
        ref={svgRef} 
        width={width} 
        height={height}
        className="h-full border border-gray-200 dark:border-gray-700 rounded-lg"
        style={{ display: 'block', minWidth: `${width}px` }} 
      />
      
      {/* Render the SankeyTooltip component */}
      <SankeyTooltip 
        data={tooltipData}
        position={tooltipPosition}
        containerRef={containerRef as React.RefObject<HTMLDivElement>}
        colors={colors}
      />
    </div>
  );
}