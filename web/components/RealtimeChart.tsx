"use client";

import React, { useState, useEffect, useRef, useCallback, useTransition, useMemo } from "react";
import { useTemplateBuffer } from "@/lib/DataStreamContext";
import { chartWindow } from "@/lib/templateBuffer";
import { changeTrackerPrimers, staleBefore, windowedHistory } from "@/lib/chartHistory";
import { StratumV1Data } from "@/lib/types";
import { useHistoricalData } from "@/lib/HistoricalDataContext";
import { usePoolFilter } from "@/components/PoolFilterContext";
import { useLatencyAdjusted } from "./TimingDisplayContext";
import { effectiveTimestamp } from "@/utils/latency";
import {
  TemplateChangeTracker,
  getChangeTypeDisplay,
  byReceiveTime,
  receiveTimeMs,
  HIDDEN_CHANGE_TYPES,
  TemplateChangeResult,
  TemplateChangeType,
} from "@/utils/templateChangeDetection";
import { getFormattedCoinbaseAsciiTag } from "@/utils/bitcoinUtils";
import { Info } from "lucide-react";
import { blockMarkers, formatUtcMillis, type BlockMarker } from "@/lib/blockMarkers";
import { usePerfGateHandle } from "@/lib/perfReady";

// Convert HSL color to RGB format for better canvas compatibility
const hslToRgb = (hslString: string): string => {
  // Parse HSL string like "hsl(120, 70%, 50%)"
  const match = hslString.match(/hsl\((\d+),\s*(\d+)%,\s*(\d+)%\)/);
  if (!match) return hslString; // Return original if not HSL format
  
  const h = parseInt(match[1]) / 360;
  const s = parseInt(match[2]) / 100;
  const l = parseInt(match[3]) / 100;
  
  const hue2rgb = (p: number, q: number, t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1/6) return p + (q - p) * 6 * t;
    if (t < 1/2) return q;
    if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
    return p;
  };
  
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const r = Math.round(hue2rgb(p, q, h + 1/3) * 255);
  const g = Math.round(hue2rgb(p, q, h) * 255);
  const b = Math.round(hue2rgb(p, q, h - 1/3) * 255);
  
  return `rgb(${r}, ${g}, ${b})`;
};

// Generate a consistent color from a string (pool name)
const stringToColor = (str: string): string => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  
  // Convert to HSL with fixed saturation and lightness for better visibility
  const h = Math.abs(hash % 360);
  return `hsl(${h}, 70%, 50%)`;
};

// Neutral gray for segments with no visible changes
const NO_CHANGE_COLOR = 'hsl(0, 0%, 35%)';

// Extract a deterministic content string from the new values of visible changes.
// Two pools with the same actual changes (e.g. same RSK hash + same merkle branches)
// produce the same content string and thus the same color.
const extractChangeContentKey = (changeInfo: TemplateChangeResult): string => {
  if (!changeInfo.hasChanges || changeInfo.changeTypes.length === 0) return '';

  const visibleTypes = changeInfo.changeTypes.filter(t => !HIDDEN_CHANGE_TYPES.has(t));
  if (visibleTypes.length === 0) return '';

  const parts: string[] = [];
  const d = changeInfo.changeDetails;

  // Add content for each visible change type, sorted for determinism
  const sortedTypes = [...visibleTypes].sort();
  for (const type of sortedTypes) {
    switch (type) {
      case TemplateChangeType.AUXPOW_HASH:
        parts.push(`A:${d.auxPowHash?.new ?? ''}`);
        break;
      case TemplateChangeType.MERKLE_BRANCHES:
        parts.push(`M:${(d.merkleBranches?.new ?? []).join(',')}`);
        break;
      case TemplateChangeType.CLEAN_JOBS:
        parts.push(`C:${d.cleanJobs?.new ?? ''}`);
        break;
      case TemplateChangeType.PREV_HASH:
        parts.push(`P:${d.prevHash?.new ?? ''}`);
        break;
      case TemplateChangeType.HEIGHT:
        parts.push(`H:${d.height?.new ?? ''}`);
        break;
      case TemplateChangeType.VERSION:
        parts.push(`V:${d.version?.new ?? ''}`);
        break;
      case TemplateChangeType.NBITS:
        parts.push(`N:${d.nbits?.new ?? ''}`);
        break;
      case TemplateChangeType.EXTRANONCE2_LENGTH:
        parts.push(`E:${d.extranonce2Length?.new ?? ''}`);
        break;
      case TemplateChangeType.TX_VERSION:
        parts.push(`X:${d.txVersion?.new ?? ''}`);
        break;
      case TemplateChangeType.TX_LOCKTIME:
        parts.push(`L:${d.txLocktime?.new ?? ''}`);
        break;
      case TemplateChangeType.INPUT_SEQUENCE:
        parts.push(`I:${d.inputSequence?.new ?? ''}`);
        break;
      case TemplateChangeType.WITNESS_NONCE:
        parts.push(`W:${d.witnessNonce?.new ?? ''}`);
        break;
      case TemplateChangeType.COINBASE_OUTPUTS:
        parts.push(`U:${JSON.stringify(d.coinbaseOutputs?.new ?? [])}`);
        break;
      case TemplateChangeType.AUXPOW_MERKLE_SIZE:
        parts.push(`K:${d.auxPowMerkleSize?.new ?? ''}`);
        break;
      case TemplateChangeType.AUXPOW_NONCE:
        parts.push(`J:${d.auxPowNonce?.new ?? ''}`);
        break;
      case TemplateChangeType.SCRIPTSIG_DATA:
        parts.push(`S:${d.scriptSigData?.new ?? ''}`);
        break;
      case TemplateChangeType.SESSION:
      case TemplateChangeType.OTHER:
        parts.push(`${type}:`);
        break;
      default: {
        // OP_RETURN protocol changes — include protocol name and new data
        if (d.opReturnProtocols) {
          // Find the protocol name(s) that map to this change type
          for (const protocol of d.opReturnProtocols.changed) {
            const newData = d.opReturnProtocols.new.get(protocol);
            const contentStr = newData?.dataHex ?? JSON.stringify(newData?.details ?? '');
            parts.push(`${type}:${protocol}:${contentStr}`);
          }
        } else {
          parts.push(`${type}:`);
        }
        break;
      }
    }
  }

  return parts.join('|');
};

// Segment colours, cached across redraws (perf harness, #157). A point's change info is computed once and reused, so
// the first lookup is by object (no content string built); the content-key map dedupes equal changes across points.
type SegmentColor = { hsl: string; rgb: string; text: string };
const segmentColorByChange = new WeakMap<TemplateChangeResult, SegmentColor>();
const segmentColorByKey = new Map<string, SegmentColor>();
let noChangeColor: SegmentColor | undefined;

function segmentColorFor(changeInfo: TemplateChangeResult | undefined): SegmentColor {
  if (!changeInfo) return (noChangeColor ??= colorTriple(NO_CHANGE_COLOR));
  const byObject = segmentColorByChange.get(changeInfo);
  if (byObject) return byObject;
  const contentKey = extractChangeContentKey(changeInfo);
  let c = segmentColorByKey.get(contentKey);
  if (!c) {
    c = colorTriple(contentKey ? stringToColor(contentKey) : NO_CHANGE_COLOR);
    if (segmentColorByKey.size >= 5000) segmentColorByKey.clear(); // bounded
    segmentColorByKey.set(contentKey, c);
  }
  segmentColorByChange.set(changeInfo, c);
  return c;
}

/** The part of two hex strings around their first difference (for the tooltip), so a change past the start shows. */
function diffWindow(oldHex: string, newHex: string, width = 24): [string, string] {
  let i = 0;
  while (i < oldHex.length && i < newHex.length && oldHex[i] === newHex[i]) i++;
  const start = Math.max(0, i - 4);
  const cut = (h: string) => (start > 0 ? '…' : '') + h.slice(start, start + width) + (h.length > start + width ? '…' : '');
  return [cut(oldHex), cut(newHex)];
}

/** What a result without change types means, for the tooltip (they all draw the same gray bar). */
function statusNote(info: TemplateChangeResult): string | null {
  if (info.status === 'first') return 'First template seen: nothing to compare with';
  if (info.status === 'gap') return 'Templates may have been missed before this one (page load, pause, reconnect or throttling) and no history read has covered it yet: not compared';
  if (info.status === 'otherConnection') return 'From another of our connections than the previous template: not compared';
  if (info.status === 'outOfOrder') return 'Received out of order: not compared';
  if (info.changeTypes.length === 0) return 'Identical to the previous template';
  if (info.changeTypes.every(t => HIDDEN_CHANGE_TYPES.has(t))) return 'Only changes not drawn on the bar (listed below)';
  return null;
}

function colorTriple(hsl: string): SegmentColor {
  return { hsl, rgb: hslToRgb(hsl), text: getContrastingTextColor(hsl) };
}

// Determine contrasting text color using WCAG relative luminance from the rendered RGB color.
const getContrastingTextColor = (backgroundColor: string): string => {
  const rgb = hslToRgb(backgroundColor);
  const m = rgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
  if (m) {
    const lin = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const lum = 0.2126 * lin(+m[1]) + 0.7152 * lin(+m[2]) + 0.0722 * lin(+m[3]);
    return lum > 0.32 ? '#000000' : '#ffffff';
  }
  return '#ffffff';
};

// Format timestamp to microseconds
const formatMicroseconds = (timestamp: number): string => {
  // Get just the microseconds part
  const date = new Date(timestamp);
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const seconds = date.getSeconds().toString().padStart(2, '0');
  const millis = date.getMilliseconds().toString().padStart(3, '0');
  
  return `${hours}:${minutes}:${seconds}.${millis}`;
};

// Compact axis format for narrow charts.
const formatCompactTime = (timestamp: number): string => {
  const date = new Date(timestamp);
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const seconds = date.getSeconds().toString().padStart(2, '0');
  const millis = date.getMilliseconds().toString().padStart(3, '0');
  return `${minutes}:${seconds}.${millis}`;
};

interface ChartDataPoint {
  timestamp: number;
  poolName: string;
  poolIndex: number;
  height: number;
  version?: string;
  clean_jobs?: boolean | string;
  prev_hash?: string;
  nbits?: string;
  ntime?: string;
  changeInfo?: TemplateChangeResult;
  changeDisplay?: string;
  asciiTag?: string;
  // Fields needed for asciiTag calculation
  coinbase1?: string;
  coinbase2?: string;
  extranonce1?: string;
  extranonce2_length?: number;
  [key: string]: unknown;
}


interface RealtimeChartProps {
  paused?: boolean;
  filterBlockHeight?: number;
  timeWindow?: number; // Time window in seconds
  pointSize?: number; // Size of data points in pixels
  fontScale?: number; // Scales chart/label typography for compact layouts
  chartSidePadding?: number; // Left/right chart padding (excluding pool names panel)
  hideHeader?: boolean; // Hide the title and options
  showLabels?: boolean; // Show labels for data points
  showPoolNames?: boolean; // Show static pool names column on the right
  showPoolAsciiTag?: boolean; // Show coinbase ASCII line in pool names panel
  truncatePoolNames?: boolean; // Truncate pool names with ellipsis when they exceed available width
  poolNamesPanelWidth?: number; // Width of pool names panel in px when enabled
  poolNamesInnerPadding?: number; // Inner padding inside pool names panel (px)
  sortByTimeReceived?: boolean; // External sorting control (overrides internal state when provided)
  headerRightControl?: React.ReactNode; // Optional control shown to the right of Options
}

// Define pool colors map type
interface PoolColorsMap {
  [poolName: string]: string;
}

// Chart renderer component base
function RealtimeChartBase({ 
  paused = false, 
  filterBlockHeight,
  timeWindow = 30, // Default to 30 seconds
  fontScale = 1,
  chartSidePadding = 20,
  hideHeader = false,
  showLabels: propShowLabels,
  showPoolNames = false,
  showPoolAsciiTag = true,
  truncatePoolNames = false,
  poolNamesPanelWidth = 180,
  poolNamesInnerPadding = 10,
  sortByTimeReceived: propSortByTimeReceived,
  headerRightControl
}: RealtimeChartProps) {
  // Shared template buffer: pre-filled from history, then fed by the stream; survives switching views (#130)
  const {
    entries: bufferedTemplates,
    epoch: bufferEpoch,
    tipHeight: bufferTipHeight,
    prefill,
  } = useTemplateBuffer();
  const prefillSettled = prefill.status !== "pending" && prefill.status !== "loading";
  const setChartPerfReady = usePerfGateHandle("timing-chart");
  // Marks chartData arrays produced after prefill settled so drawChart() can signal ready without extra React state (#362).
  const postPrefillDataRef = useRef<WeakSet<ChartDataPoint[]>>(new WeakSet());
  const postPrefillEmptyRef = useRef(false);
  
  // Get historical data from context
  const { historicalData, isHistoricalDataLoaded } = useHistoricalData();
  
  // Pool visibility filter
  const { isPoolVisible } = usePoolFilter();

  // Latency-adjusted display setting (shared with height page via "timing-chart" key)
  const [latencyAdjusted] = useLatencyAdjusted("timing-chart");

  // Check if we're in historical mode (viewing a specific historical block)
  const isHistoricalBlock = filterBlockHeight !== undefined && filterBlockHeight !== -1;
  
  // Add useTransition for non-urgent UI updates
  const [, startTransition] = useTransition();
  
  // Local state for time window to enable changing it
  const [localTimeWindow, setLocalTimeWindow] = useState(timeWindow);
  
  // State for visualization options
  const [localShowLabels, setLocalShowLabels] = useState(false); // Off by default
  const [localSortByTimeReceived, setLocalSortByTimeReceived] = useState(true); // True = time received descending by default
  
  // Use prop if provided, otherwise use local state
  const showLabels = propShowLabels !== undefined ? propShowLabels : localShowLabels;
  const sortByTimeReceived = propSortByTimeReceived !== undefined ? propSortByTimeReceived : localSortByTimeReceived;
  const [showOptionsMenu, setShowOptionsMenu] = useState(false);
  const [hoveredPoint, setHoveredPoint] = useState<ChartDataPoint | null>(null);
  const [hoveredMarker, setHoveredMarker] = useState<(BlockMarker & { x: number }) | null>(null);
  // Block marker labels as drawn (canvas px), for hover hit-testing.
  const markerLabelRectsRef = useRef<Array<BlockMarker & { x: number; left: number; right: number; bottom: number }>>([]);
  const uiFontScale = Math.max(0.65, Math.min(1.25, fontScale));
  // Keep track of dimensions and time domain
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [timeDomain, setTimeDomain] = useState<[number, number]>([0, 0]);
  const narrowChart = dimensions.width > 0 && dimensions.width < 520;
  const effectivePoolNamesWidth = useMemo(() => {
    if (!showPoolNames) return 0;
    const base = Math.max(40, Math.min(300, poolNamesPanelWidth));
    return narrowChart ? Math.min(base, Math.max(96, Math.round(dimensions.width * 0.34))) : base;
  }, [showPoolNames, poolNamesPanelWidth, narrowChart, dimensions.width]);
  const chartMargin = useMemo(
    () => ({ top: 30, right: effectivePoolNamesWidth, bottom: 48, left: narrowChart ? Math.min(chartSidePadding, 8) : chartSidePadding }),
    [effectivePoolNamesWidth, chartSidePadding, narrowChart]
  );
  
  // Refs for DOM elements and data
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const optionsMenuRef = useRef<HTMLDivElement>(null);
  const [showLegend, setShowLegend] = useState(false);
  const legendRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Data storage
  const [chartData, setChartData] = useState<ChartDataPoint[]>([]);
  const [poolColors, setPoolColors] = useState<PoolColorsMap>({});
  const [poolRankings, setPoolRankings] = useState<Map<string, number>>(new Map());
  const [allPoolNames, setAllPoolNames] = useState<string[]>([]); // Track all pools we've ever seen
  const [maxPoolCount, setMaxPoolCount] = useState<number>(10); // Track maximum pool count for stable scaling
  
  // Filtered views for rendering - data pipeline keeps everything, display respects pool filter
  const visibleChartData = useMemo(
    () => chartData.filter(p => isPoolVisible(p.poolName)),
    [chartData, isPoolVisible]
  );
  const visiblePoolNames = useMemo(
    () => allPoolNames.filter(n => isPoolVisible(n)),
    [allPoolNames, isPoolVisible]
  );
  // New-block markers: the first job any feed sends on each new parent, from all feeds (lib/blockMarkers.ts).
  const markers = useMemo(
    () => blockMarkers(chartData, isHistoricalBlock ? { completeHeight: filterBlockHeight } : { tipHeight: bufferTipHeight }),
    [chartData, isHistoricalBlock, filterBlockHeight, bufferTipHeight]
  );
  const visibleMaxPoolCount = useMemo(
    () => Math.max(visiblePoolNames.length, 10),
    [visiblePoolNames]
  );
  
  const poolDataHistoryRef = useRef<Map<string, ChartDataPoint[]>>(new Map());
  const timeDomainRef = useRef<[number, number]>([0, 0]);
  const localTimeWindowRef = useRef<number>(timeWindow);
  const dimensionsRef = useRef(dimensions);
  // Change detection is stateful per pool; keep the tracker in a ref so the
  // baselines survive re-renders and batched updates. Reset when the viewed
  // block height changes or when latency adjustment re-keys the timeline.
  const changeTrackerRef = useRef<TemplateChangeTracker>(new TemplateChangeTracker());
  // Templates in the batch being processed that follow a gap (TemplateBuffer.markGap): not compared.
  const gapBeforeRef = useRef<WeakSet<StratumV1Data>>(new WeakSet());
  // Incremental feed from the shared buffer: the last entry processed, and when to rebuild from scratch instead
  // (first run, out-of-order arrivals such as the pre-fill, a time-window change, or a reset below).
  const lastSeqRef = useRef(0);
  const lastEpochRef = useRef<number | null>(null);
  const lastWindowRef = useRef<number | null>(null);
  const needsRebuildRef = useRef(true);
  
  // Track if we've already loaded historical data for a given block height
  const [, setHistoricalDataLoaded] = useState(false);
  const currentBlockHeightRef = useRef<number | undefined>(filterBlockHeight);
  
  // Function to sort pool names based on current sorting mode
  const sortPoolNames = useCallback((poolNames: string[], chartData: ChartDataPoint[]) => {
    if (!sortByTimeReceived) {
      // Alphabetical sorting
      return [...poolNames].sort();
    } else {
      // Time received descending - get the latest timestamp for each pool
      const poolLatestTimestamps = new Map<string, number>();
      
      chartData.forEach(point => {
        const currentLatest = poolLatestTimestamps.get(point.poolName) || 0;
        if (point.timestamp > currentLatest) {
          poolLatestTimestamps.set(point.poolName, point.timestamp);
        }
      });
      
      // Sort by latest timestamp descending, then alphabetically for ties
      return [...poolNames].sort((a, b) => {
        const aTime = poolLatestTimestamps.get(a) || 0;
        const bTime = poolLatestTimestamps.get(b) || 0;
        
        if (aTime !== bTime) {
          return bTime - aTime; // Descending order (newest first)
        }
        
        // If timestamps are equal, sort alphabetically
        return a.localeCompare(b);
      });
    }
  }, [sortByTimeReceived]);
  
  
  // Reset the historical data loaded flag when the block height changes
  useEffect(() => {
    if (currentBlockHeightRef.current !== filterBlockHeight) {
      setHistoricalDataLoaded(false);
      currentBlockHeightRef.current = filterBlockHeight;
      
      // Clear existing data when switching between blocks
      poolDataHistoryRef.current.clear();
      needsRebuildRef.current = true;
      setChartData([]);

      // Reset change-detection baselines to prevent stale cross-height comparisons
      changeTrackerRef.current.reset();
      
      // Reset pool tracking when switching blocks
      if (isHistoricalBlock) {
        setAllPoolNames([]);
      }
    }
  }, [filterBlockHeight, isHistoricalBlock]);
  
  // Update refs when values change
  useEffect(() => {
    localTimeWindowRef.current = timeWindow;
  }, [timeWindow]);

  useEffect(() => {
    timeDomainRef.current = timeDomain;
  }, [timeDomain]);
  
  useEffect(() => {
    dimensionsRef.current = dimensions;
  }, [dimensions]);
  
  // Draw the chart - implemented as a memoized function to allow use in dependencies
  const drawChart = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    // Get pixel ratio and use it directly
    const pixelRatio = window.devicePixelRatio || 1;
    ctx.resetTransform();
    ctx.scale(pixelRatio, pixelRatio);
    
    // Clear the canvas
    ctx.clearRect(0, 0, dimensions.width, dimensions.height);
    
    markerLabelRectsRef.current = [];

    // Skip if no visible data
    if (visibleChartData.length === 0) {
      ctx.fillStyle = 'rgba(150, 150, 150, 0.5)';
      ctx.font = '14px sans-serif';
      ctx.textAlign = 'center';
      
      if (isHistoricalBlock && isHistoricalDataLoaded) {
        ctx.fillText('No data available for this block', dimensions.width / 2, dimensions.height / 2);
      } else {
        ctx.fillText('No data available', dimensions.width / 2, dimensions.height / 2);
      }
      return;
    }

    // Calculate margin and available area
    const margin = chartMargin;
    const availableWidth = dimensions.width - margin.left - margin.right;
    const availableHeight = dimensions.height - margin.top - margin.bottom;
    
    // Group data by pool name
    const groupedData = new Map<string, ChartDataPoint[]>();
    visibleChartData.forEach(point => {
      if (!groupedData.has(point.poolName)) {
        groupedData.set(point.poolName, []);
      }
      groupedData.get(point.poolName)!.push(point);
    });
    
    // Use visible pool names for stable vertical positioning
    const basePoolNames = visiblePoolNames.length > 0 
      ? visiblePoolNames 
      : Array.from(groupedData.keys());
    
    // Apply sorting based on current sorting mode
    const stablePoolNames = sortPoolNames(basePoolNames, visibleChartData);
    
    // Get min/max timestamps for domain calculation
    const timestamps = visibleChartData.map(point => point.timestamp);
    const minTime = Math.min(...timestamps);
    const maxTime = Math.max(...timestamps);
    
    // If we don't have a valid time domain from data stream, use the min/max from the data
    const currentTimeDomain = timeDomainRef.current;
    const useCalculatedDomain = currentTimeDomain[0] === 0 && currentTimeDomain[1] === 0;
    const effectiveTimeDomain: [number, number] = useCalculatedDomain 
      ? [minTime, maxTime] 
      : currentTimeDomain;
    
    // Helper functions for coordinate conversion
    const timestampToPixel = (timestamp: number): number => {
      // Check for invalid domain that would cause division by zero
      if (effectiveTimeDomain[1] === effectiveTimeDomain[0]) {
        return margin.left + availableWidth / 2; // Center point
      }
      
      const ratio = (timestamp - effectiveTimeDomain[0]) / (effectiveTimeDomain[1] - effectiveTimeDomain[0]);
      return margin.left + ratio * availableWidth;
    };
    
    const poolIndexToPixel = (index: number, poolName: string): number => {
      // Get the index of the pool in the stable pool names list
      const poolIndex = stablePoolNames.indexOf(poolName);
      
      // If pool is not in stable list, use a fallback
      const effectivePoolIndex = poolIndex >= 0 ? poolIndex : (stablePoolNames.length + index % 5);
      
      const denominator = Math.max(stablePoolNames.length, visibleMaxPoolCount, 10);
      const ratio = effectivePoolIndex / denominator;
      
      return margin.top + ratio * availableHeight;
    };
    
    // Draw axes
    ctx.strokeStyle = 'rgba(150, 150, 150, 0.3)';
    ctx.lineWidth = 1;
    
    // Draw x-axis
    ctx.beginPath();
    ctx.moveTo(margin.left, dimensions.height - margin.bottom);
    ctx.lineTo(dimensions.width - margin.right, dimensions.height - margin.bottom);
    ctx.stroke();
    
    // Draw x-axis tick marks and labels with adaptive density to avoid overlap on narrow charts.
    const useCompactTimeLabels = availableWidth < 360;
    const formatTickLabel = (timestamp: number) =>
      useCompactTimeLabels ? formatCompactTime(timestamp) : formatMicroseconds(timestamp);

    ctx.fillStyle = 'rgba(150, 150, 150, 0.8)';
    ctx.font = `${Math.max(8, Math.round(10 * uiFontScale))}px sans-serif`;
    ctx.textAlign = 'center';

    let tickCount = 5;
    while (tickCount > 3) {
      const tickWidth = availableWidth / (tickCount - 1);
      let overlaps = false;

      for (let i = 0; i < tickCount; i++) {
        const timestamp = effectiveTimeDomain[0] + (i / (tickCount - 1)) * (effectiveTimeDomain[1] - effectiveTimeDomain[0]);
        const label = formatTickLabel(timestamp);
        const labelWidth = ctx.measureText(label).width;
        if (labelWidth > tickWidth - 8) {
          overlaps = true;
          break;
        }
      }

      if (!overlaps) {
        break;
      }
      tickCount -= 1;
    }

    const tickWidth = availableWidth / (tickCount - 1);
    
    for (let i = 0; i < tickCount; i++) {
      const x = margin.left + i * tickWidth;
      const timestamp = effectiveTimeDomain[0] + (i / (tickCount - 1)) * (effectiveTimeDomain[1] - effectiveTimeDomain[0]);
      
      // Draw tick mark
      ctx.beginPath();
      ctx.moveTo(x, dimensions.height - margin.bottom);
      ctx.lineTo(x, dimensions.height - margin.bottom + 5);
      ctx.stroke();
      
      // Anchor edge ticks inside the plot bounds so the first/last timestamp never clips
      ctx.textAlign = i === 0 ? 'left' : i === tickCount - 1 ? 'right' : 'center';
      ctx.fillText(formatTickLabel(timestamp), x, dimensions.height - margin.bottom + 15);
    }
    
    // Draw contiguous bar segments for each pool
    const barDenominator = Math.max(stablePoolNames.length, visibleMaxPoolCount, 10);
    const barRowHeight = availableHeight / barDenominator;
    const barHeight = Math.max(barRowHeight - 1, 1); // 1px vertical gap between rows

    const getSegmentColor = segmentColorFor;

    groupedData.forEach((points, poolName) => {
      // Sort points oldest to newest (should already be sorted, but ensure)
      const sorted = [...points].sort((a, b) => a.timestamp - b.timestamp);

      let labelDrawn = false;

      for (let i = 0; i < sorted.length; i++) {
        const point = sorted[i];
        const nextPoint = i + 1 < sorted.length ? sorted[i + 1] : null;

        const y = poolIndexToPixel(point.poolIndex, point.poolName);
        const barTop = y - barHeight / 2;

        // Raw pixel positions (unclamped) for segment start and end
        const rawXStart = timestampToPixel(point.timestamp);
        const rawXEnd = nextPoint
          ? timestampToPixel(nextPoint.timestamp)
          : dimensions.width - margin.right;

        // Skip segments entirely outside the visible area
        if (rawXEnd <= margin.left || rawXStart >= dimensions.width - margin.right) continue;
        if (y < margin.top - barHeight || y > dimensions.height - margin.bottom + barHeight) continue;

        // Clamp to visible area so bars scroll naturally at the left edge
        const xStart = Math.max(rawXStart, margin.left);
        const xEnd = Math.min(rawXEnd, dimensions.width - margin.right);
        const barWidth = Math.max(xEnd - xStart, 1);

        // Color from the segment's change content (deterministic per unique change set)
        const segColor = getSegmentColor(point.changeInfo);

        // Draw bar fill
        ctx.fillStyle = segColor.rgb;
        ctx.fillRect(xStart, barTop, barWidth, barHeight);

        // Draw a dark divider at the segment boundary (right edge of this bar)
        if (nextPoint) {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
          ctx.fillRect(xEnd - 1, barTop, 2, barHeight);
        }

        // Draw change indicator text on the bar if it fits
        const hasChangeInfo = point.changeInfo && point.changeInfo.hasChanges;
        if (hasChangeInfo && point.changeDisplay) {
          const text = point.changeDisplay;
          const fontSize = Math.max(7, Math.min(12, Math.round(barHeight * 0.5 * uiFontScale)));
          ctx.font = `${fontSize}px monospace`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';

          const textWidth = ctx.measureText(text).width;
          if (textWidth + 4 <= barWidth) {
            ctx.fillStyle = segColor.text;
            ctx.fillText(text, xStart + barWidth / 2, y);
          } else if (barWidth >= 3) {
            // Too narrow for text — draw thin white tick at segment start
            ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
            ctx.fillRect(xStart, barTop, 1, barHeight);
          }
        }

        // Draw pool name label once per pool on the first segment where it fits
        if (showLabels && !labelDrawn) {
          ctx.fillStyle = segColor.text;
          ctx.font = `${Math.max(7, Math.round(9 * uiFontScale))}px sans-serif`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const labelX = xStart + 3;
          if (labelX + ctx.measureText(poolName).width < xEnd) {
            ctx.fillText(poolName, labelX, y);
            labelDrawn = true;
          }
        }

        // Highlight hovered segment
        if (hoveredPoint && point.timestamp === hoveredPoint.timestamp && point.poolName === hoveredPoint.poolName) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
          ctx.lineWidth = 2;
          ctx.strokeRect(xStart, barTop, barWidth, barHeight);
        }
      }
    });
    
    // New-block markers: a thin dashed line over the bars at the first job on each new parent, height at the top.
    if (markers.length > 0) {
      const plotLeft = margin.left;
      const plotRight = dimensions.width - margin.right;
      const labelFontSize = Math.max(8, Math.round(10 * uiFontScale));
      const labelTop = 2;
      const labelBottom = labelTop + labelFontSize + 2;
      ctx.save();
      ctx.font = `${labelFontSize}px sans-serif`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      let lastLabelRight = -Infinity;
      for (const marker of markers) {
        const x = Math.round(timestampToPixel(marker.timestamp)) + 0.5;
        if (x < plotLeft || x > plotRight) continue;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, labelBottom);
        ctx.lineTo(x, dimensions.height - margin.bottom);
        ctx.stroke();

        // labelled with the block found (one below the height its templates work on), as the blocks strip labels it
        const text = String(marker.height - 1);
        const width = ctx.measureText(text).width;
        const left = Math.max(plotLeft, Math.min(x - width / 2, plotRight - width));
        if (left < lastLabelRight + 4) continue; // don't overlap the previous label
        // Dark backing: with few or tall rows the top row's bar reaches into the label strip
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.fillRect(left - 2, labelTop - 1, width + 4, labelFontSize + 3);
        ctx.fillStyle = 'rgba(150, 150, 150, 0.9)';
        ctx.fillText(text, left, labelTop);
        lastLabelRight = left + width;
        markerLabelRectsRef.current.push({ ...marker, x, left: left - 2, right: left + width + 2, bottom: labelBottom });
      }
      ctx.restore();
    }

    // Draw pool names on the right side if enabled
    if (showPoolNames && stablePoolNames.length > 0) {
      // Draw vertical separator line
      const separatorX = dimensions.width - effectivePoolNamesWidth;
      ctx.strokeStyle = 'rgba(150, 150, 150, 0.3)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(separatorX, margin.top);
      ctx.lineTo(separatorX, dimensions.height - margin.bottom);
      ctx.stroke();
      
      // Calculate row height for horizontal separators
      const denominator = Math.max(stablePoolNames.length, visibleMaxPoolCount, 10);
      const rowHeight = availableHeight / denominator;
      
      // Draw horizontal row separator lines between pools
      ctx.strokeStyle = 'rgba(150, 150, 150, 0.2)'; // Slightly more visible for row separation
      ctx.lineWidth = 1;
      for (let i = 1; i < stablePoolNames.length; i++) {
        // Position line at the boundary between rows (halfway between pool centers)
        const y = margin.top + (i * rowHeight) - (rowHeight / 2);
        ctx.beginPath();
        // Draw separator line only in the chart area (not extending into pool names section)
        ctx.moveTo(margin.left, y);
        ctx.lineTo(separatorX, y);
        ctx.stroke();
      }
      
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      
      const poolNamesX = separatorX + poolNamesInnerPadding;
      
      // Set font size proportional to row height (about 40% of row height, with min/max bounds)
      const fontSize = Math.max(8, Math.min(18, Math.floor(rowHeight * 0.4 * uiFontScale)));
      ctx.font = `${fontSize}px monospace`;
      
      stablePoolNames.forEach((poolName, index) => {
        const y = poolIndexToPixel(index, poolName);

        // Use the latest segment's change-based color for the pool label
        const poolDataPoints = visibleChartData.filter(point => point.poolName === poolName);
        const latestPoint = poolDataPoints.sort((a, b) => b.timestamp - a.timestamp)[0];
        const segColor = getSegmentColor(latestPoint?.changeInfo);

        // Calculate background width extending to right edge with padding
        const rightPadding = poolNamesInnerPadding;
        const backgroundWidth = dimensions.width - (poolNamesX - 2) - rightPadding;

        // Draw colored background rectangle extending full row height and to right edge
        ctx.fillStyle = segColor.rgb;
        ctx.fillRect(poolNamesX - 2, y - rowHeight/2, backgroundWidth, rowHeight);

        // Draw pool name with contrasting text color and left padding
        const textColor = segColor.text;
        const textPadding = Math.max(4, poolNamesInnerPadding - 2); // Left padding for the text
        const maxTextWidth = backgroundWidth - textPadding - 10; // Reserve space for padding and right margin
        
        // Get ASCII tag from the latest data point (already computed above)
        const asciiTag = showPoolAsciiTag ? (latestPoint?.asciiTag || '') : '';
        
        // Draw pool name: either truncate with ellipsis, or reduce font size to fit.
        const defaultPoolNameFontSize = fontSize;
        const minPoolNameFontSize = Math.max(7, Math.floor(fontSize * 0.55));
        let fittedPoolNameFontSize = defaultPoolNameFontSize;
        let poolNameText = poolName;
        ctx.font = `${fittedPoolNameFontSize}px monospace`;

        if (truncatePoolNames || narrowChart) {
          if (ctx.measureText(poolNameText).width > maxTextWidth) {
            let start = 0;
            let end = poolName.length;
            while (start < end) {
              const mid = Math.floor((start + end + 1) / 2);
              const testText = poolName.substring(0, mid) + '...';
              const testWidth = ctx.measureText(testText).width;
              if (testWidth <= maxTextWidth) {
                start = mid;
              } else {
                end = mid - 1;
              }
            }
            poolNameText = poolName.substring(0, start) + '...';
          }
        } else {
          while (fittedPoolNameFontSize > minPoolNameFontSize && ctx.measureText(poolNameText).width > maxTextWidth) {
            fittedPoolNameFontSize -= 1;
            ctx.font = `${fittedPoolNameFontSize}px monospace`;
          }
        }
        
        // Calculate positions for pool name and ASCII tag
        const poolNameY = y - (asciiTag ? rowHeight * 0.15 : 0); // Move up slightly if ASCII tag exists
        const asciiTagY = y + rowHeight * 0.25; // Position ASCII tag below pool name
        
        // Draw pool name
        ctx.fillStyle = textColor;
        ctx.fillText(poolNameText, poolNamesX + textPadding, poolNameY);
        
        // Draw ASCII tag on new line if it exists
        if (asciiTag) {
          // Use smaller font for ASCII tag
          const originalFont = ctx.font;
          const smallerFontSize = Math.max(7, Math.floor(fittedPoolNameFontSize * 0.8));
          ctx.font = `${smallerFontSize}px monospace`;
          
          // Truncate ASCII tag if too long
          let asciiDisplayText = asciiTag;
          const asciiTextWidth = ctx.measureText(asciiDisplayText).width;
          
          if (asciiTextWidth > maxTextWidth) {
            // Binary search to find the longest ASCII tag that fits with ellipsis
            let start = 0;
            let end = asciiTag.length;
            
            while (start < end) {
              const mid = Math.floor((start + end + 1) / 2);
              const testText = asciiTag.substring(0, mid) + '...';
              const testWidth = ctx.measureText(testText).width;
              
              if (testWidth <= maxTextWidth) {
                start = mid;
              } else {
                end = mid - 1;
              }
            }
            
            asciiDisplayText = asciiTag.substring(0, start) + '...';
          }
          
          // Draw ASCII tag with slightly dimmed color
          const dimmedTextColor = textColor === '#000000' ? '#666666' : '#cccccc';
          ctx.fillStyle = dimmedTextColor;
          ctx.fillText(asciiDisplayText, poolNamesX + textPadding, asciiTagY);
          
          // Restore original font
          ctx.font = originalFont;
        }
      });
    }
    
  }, [dimensions, visibleChartData, markers, hoveredPoint, showLabels, visibleMaxPoolCount, isHistoricalBlock, isHistoricalDataLoaded, visiblePoolNames, showPoolNames, sortPoolNames, chartMargin, effectivePoolNamesWidth, poolNamesInnerPadding, showPoolAsciiTag, truncatePoolNames, narrowChart, uiFontScale]);

  // Draw the chart whenever dependencies change
  useEffect(() => {
    drawChart();
    if (dimensions.width <= 0) return;
    if (isHistoricalBlock) {
      if (isHistoricalDataLoaded) setChartPerfReady(true);
    } else if (postPrefillEmptyRef.current || postPrefillDataRef.current.has(chartData)) {
      setChartPerfReady(true);
    }
  }, [drawChart, dimensions.width, isHistoricalBlock, isHistoricalDataLoaded, chartData, setChartPerfReady]);

  // Update dimensions when container size changes
  useEffect(() => {
    const currentContainer = containerRef.current;
    if (!currentContainer) return;
    
    const updateDimensions = () => {
      if (!currentContainer || !canvasRef.current) return;
      
      const { width, height } = currentContainer.getBoundingClientRect();
      
      // Only update state if dimensions actually changed
      if (width !== dimensionsRef.current.width || height !== dimensionsRef.current.height) {
        // Update canvas size immediately without waiting for state update
        const pixelRatio = window.devicePixelRatio || 1;
        canvasRef.current.width = width * pixelRatio;
        canvasRef.current.height = height * pixelRatio;
        canvasRef.current.style.width = `${width}px`;
        canvasRef.current.style.height = `${height}px`;
        
        // Update state (will trigger drawChart via dependency)
        setDimensions({ width, height });
      }
    };
    
    // Initial update
    updateDimensions();
    
    // Add resize listener
    const resizeObserver = new ResizeObserver(() => {
      // Use requestAnimationFrame to throttle updates
      requestAnimationFrame(updateDimensions);
    });
    
    resizeObserver.observe(currentContainer);
    
    return () => {
      if (currentContainer) {
        resizeObserver.disconnect();
      }
    };
  }, []); // Empty dependency array - this effect should only run once
  
  // Parse timestamp - collector uses hex(time.time_ns())[2:] format
  const parseTimestamp = useCallback((timestampStr: string | number): number => {
    if (typeof timestampStr === 'number') return timestampStr;
    
    try {
      // For historical blocks, the timestamp might be in ISO format or similar
      if (isHistoricalBlock) {
        // First check if it's a valid date string (ISO format)
        const dateTimestamp = new Date(timestampStr).getTime();
        if (!isNaN(dateTimestamp)) {
          return dateTimestamp;
        }
        
        // Sometimes timestamps in the DB are just large numbers stored as strings
        const numValue = Number(timestampStr);
        if (!isNaN(numValue)) {
          // If it's a very large number, it might be nanoseconds
          if (numValue > 1e15) {
            const msValue = numValue / 1000000;
            return msValue;
          }
          
          // If it's a moderately large number, it might be milliseconds
          if (numValue > 1e9) {
            return numValue;
          }
          
          // If it's a smaller number, it might be seconds
          return numValue * 1000;
        }
      } else {
        // For non-historical data, first try as date string
        const dateTimestamp = new Date(timestampStr).getTime();
        if (!isNaN(dateTimestamp)) {
          return dateTimestamp;
        }
      }
      
      // Otherwise, parse as hexadecimal nanoseconds (for collector format)
      // Remove '0x' prefix if present
      const cleaned = timestampStr.replace(/^0x/, '');
      // Parse the hex string to get nanoseconds
      const nanoseconds = parseInt(cleaned, 16);
      // Convert to milliseconds for chart display
      return nanoseconds / 1000000;
    } catch {
      return Date.now(); // Fallback to current time
    }
  }, [isHistoricalBlock]);
  
  // Direct approach: Create data points from historical data when component is paused
  useEffect(() => {
    if (isHistoricalBlock && historicalData.length > 0) {
      // Create a map of pool names to indices for consistent y-axis positioning
      const basePoolNames = Array.from(new Set(historicalData.map(item => item.pool_name || 'unknown')));
      // For historical data, we'll temporarily use all points for sorting calculation
      const tempPoints = historicalData.map(item => {
        const ts = effectiveTimestamp(item, latencyAdjusted);
        return {
          poolName: item.pool_name || 'unknown',
          timestamp: typeof ts === 'string' && ts.startsWith('0x')
            ? parseInt(ts.replace(/^0x/, ''), 16) / 1000000
            : parseTimestamp(ts || 0)
        };
      });
      const poolNames = sortPoolNames(basePoolNames, tempPoints as ChartDataPoint[]);

      // Compute change detection per pool in chronological order. Historical
      // records are grouped by pool and fed through a fresh tracker so that
      // each template is compared against the previous template from the same
      // pool — the historical view previously never computed changes at all.
      const tracker = new TemplateChangeTracker();
      const recordsByPool = new Map<string, StratumV1Data[]>();
      historicalData.forEach(record => {
        const poolName = record.pool_name || 'unknown';
        const list = recordsByPool.get(poolName);
        if (list) {
          list.push(record);
        } else {
          recordsByPool.set(poolName, [record]);
        }
      });
      const changeInfoByRecord = new Map<StratumV1Data, TemplateChangeResult>();
      recordsByPool.forEach(records => {
        // Receive order, not latency-adjusted time (that is for drawing; see TemplateChangeTracker).
        records.sort(byReceiveTime);
        records.forEach(record => {
          changeInfoByRecord.set(record, tracker.process(record));
        });
      });

      // Create data points directly from historical records
      const points: ChartDataPoint[] = [];

      historicalData.forEach(record => {
        // Parse timestamp - try several formats
        let timestamp: number;
        try {
          const effectiveTs = effectiveTimestamp(record, latencyAdjusted);
          if (effectiveTs) {
            if (typeof effectiveTs === 'string' && effectiveTs.startsWith('0x')) {
              // Hex-encoded timestamp (nanoseconds)
              const cleaned = effectiveTs.replace(/^0x/, '');
              timestamp = parseInt(cleaned, 16) / 1000000; // Convert to milliseconds
            } else if (typeof effectiveTs === 'string' && /^[0-9a-f]+$/i.test(effectiveTs)) {
              // Non-prefixed hex timestamp
              timestamp = parseInt(effectiveTs, 16) / 1000000; // Convert to milliseconds
            } else {
              // Try as a regular timestamp
              timestamp = parseTimestamp(effectiveTs);
            }
          } else {
            timestamp = Date.now() - Math.random() * 1000; // Random timestamp in last second
          }
          
          // Get stable pool index
          const poolName = record.pool_name || 'unknown';
          const poolIndex = poolNames.indexOf(poolName) + 1; // +1 to avoid 0 index
          
          // Get ASCII tag for historical data
          const asciiTag = record.coinbase1 && record.extranonce1 && record.extranonce2_length !== undefined && record.coinbase2
            ? getFormattedCoinbaseAsciiTag(
                record.coinbase1,
                record.extranonce1,
                record.extranonce2_length,
                record.coinbase2
              )
            : '';

          const changeInfo = changeInfoByRecord.get(record);

          points.push({
            timestamp,
            poolName,
            poolIndex,
            height: record.height || 0,
            // Include other fields for display
            version: record.version,
            prev_hash: record.prev_hash,
            nbits: record.nbits,
            ntime: record.ntime,
            asciiTag,
            changeInfo,
            changeDisplay: changeInfo ? getChangeTypeDisplay(changeInfo.changeTypes) : '',
            // Fields needed for asciiTag calculation
            coinbase1: record.coinbase1,
            coinbase2: record.coinbase2,
            extranonce1: record.extranonce1,
            extranonce2_length: record.extranonce2_length,
            clean_jobs: record.clean_jobs,
          });
        } catch {
          // Skip failed records silently
        }
      });
      
      // Sort by timestamp
      points.sort((a, b) => a.timestamp - b.timestamp);
      
      // If min and max timestamps are identical, artificially spread them apart
      const timestamps = points.map(p => p.timestamp);
      const minTime = Math.min(...timestamps);
      const maxTime = Math.max(...timestamps);
      
      if (minTime === maxTime && points.length > 0) {
        // Spread the points horizontally by adding artificial offset based on their order
        points.forEach((point, index) => {
          point.timestamp += index * 100; // Add 100ms spacing between points
        });
      }
      
      // Set domain for drawing
      const newTimestamps = points.map(p => p.timestamp);
      const newMinTime = Math.min(...newTimestamps);
      const newMaxTime = Math.max(...newTimestamps);
      
      // Set time domain for the chart
      timeDomainRef.current = [newMinTime, newMaxTime];
      setTimeDomain([newMinTime, newMaxTime]);
      
      // Update the chart data
      setChartData(points);
      setHistoricalDataLoaded(true);
    }
  }, [isHistoricalBlock, historicalData, parseTimestamp, sortPoolNames, latencyAdjusted]);
  
  // Prune old data beyond the time window to prevent memory leaks.
  // Keeps one extra point before the cutoff so the bar segment straddling
  // the left edge retains its starting point and scrolls off naturally.
  const pruneOldData = useCallback((cutoffTimeMs: number, staleBeforeMs: number) => {
    poolDataHistoryRef.current.forEach((history, poolName) => {
      // Keeps the point before the cutoff even when nothing newer is in the window (#143): that point is the
      // pool's current bar, which must keep scrolling off the left edge instead of vanishing.
      poolDataHistoryRef.current.set(poolName, windowedHistory(history, cutoffTimeMs, staleBeforeMs));
    });
  }, []);
  

  // Handle canvas mouse events
  const handleCanvasMouseMove = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const marker = markerLabelRectsRef.current.find(m => x >= m.left && x <= m.right && y <= m.bottom + 2);
    setHoveredMarker(prev =>
      marker
        ? (prev && prev.timestamp === marker.timestamp && prev.x === marker.x ? prev : { height: marker.height, timestamp: marker.timestamp, x: marker.x })
        : null
    );
    if (marker) {
      setHoveredPoint(null);
      return;
    }

    if (visibleChartData.length === 0) {
      setHoveredPoint(null);
      return;
    }

    const margin = chartMargin;
    const availableWidth = dimensions.width - margin.left - margin.right;
    const availableHeight = dimensions.height - margin.top - margin.bottom;

    const currentPoolNames = Array.from(new Set(visibleChartData.map(point => point.poolName)));
    const basePoolNames = visiblePoolNames.length > 0
      ? visiblePoolNames
      : currentPoolNames;
    const stablePoolNames = sortPoolNames(basePoolNames, visibleChartData);

    const denominator = Math.max(stablePoolNames.length, visibleMaxPoolCount, 10);
    const rowHeight = availableHeight / denominator;

    const timestamps = visibleChartData.map(point => point.timestamp);
    const minTime = Math.min(...timestamps);
    const maxTime = Math.max(...timestamps);

    const currentTimeDomain = timeDomainRef.current;
    const useCalculatedDomain = currentTimeDomain[0] === 0 && currentTimeDomain[1] === 0;
    const effectiveTimeDomain: [number, number] = useCalculatedDomain
      ? [minTime, maxTime]
      : currentTimeDomain;

    const timestampToPixel = (timestamp: number): number => {
      if (effectiveTimeDomain[1] === effectiveTimeDomain[0]) {
        return margin.left + availableWidth / 2;
      }
      const ratio = (timestamp - effectiveTimeDomain[0]) / (effectiveTimeDomain[1] - effectiveTimeDomain[0]);
      return margin.left + ratio * availableWidth;
    };

    // Group data by pool and sort each group by timestamp
    const grouped = new Map<string, ChartDataPoint[]>();
    visibleChartData.forEach(point => {
      if (!grouped.has(point.poolName)) grouped.set(point.poolName, []);
      grouped.get(point.poolName)!.push(point);
    });

    let hovered: ChartDataPoint | null = null;

    grouped.forEach((points, poolName) => {
      if (hovered) return;

      const poolIndex = stablePoolNames.indexOf(poolName);
      if (poolIndex < 0) return;

      const rowCenterY = margin.top + (poolIndex / denominator) * availableHeight;
      const barHeight = Math.max(rowHeight - 1, 1);

      // Check if mouse y is within this pool's row
      if (y < rowCenterY - barHeight / 2 || y > rowCenterY + barHeight / 2) return;

      const sorted = [...points].sort((a, b) => a.timestamp - b.timestamp);

      for (let i = 0; i < sorted.length; i++) {
        const rawXStart = timestampToPixel(sorted[i].timestamp);
        const rawXEnd = i + 1 < sorted.length
          ? timestampToPixel(sorted[i + 1].timestamp)
          : dimensions.width - margin.right;

        // Use unclamped ranges so partially visible segments still match
        if (x >= rawXStart && x < rawXEnd) {
          hovered = sorted[i];
          return;
        }
      }
    });

    setHoveredPoint(hovered);
  }, [visibleChartData, dimensions, visibleMaxPoolCount, visiblePoolNames, sortPoolNames, chartMargin]);
  
  const handleCanvasMouseLeave = useCallback(() => {
    setHoveredPoint(null);
    setHoveredMarker(null);
  }, []);

  // Handle outside click to close options menu
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (optionsMenuRef.current && !optionsMenuRef.current.contains(event.target as Node)) {
        setShowOptionsMenu(false);
      }
      if (legendRef.current && !legendRef.current.contains(event.target as Node)) {
        setShowLegend(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowLegend(false);
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);
  
  // Toggle options menu
  const toggleOptionsMenu = useCallback(() => {
    setShowOptionsMenu(prev => !prev);
  }, []);
  
  // Handle time window adjustment
  const adjustTimeWindow = useCallback((change: number) => {
    const newWindow = Math.max(5, Math.min(300, localTimeWindow + change)); // Limit between 5s and 5min
    setLocalTimeWindow(newWindow);
    localTimeWindowRef.current = newWindow;
  }, [localTimeWindow]);
  
  // Process data and filter by time window
  const processData = useCallback((stratumData: StratumV1Data[]) => {
    // Filter by block height if needed
    let filteredData = stratumData;
    
    if (isHistoricalBlock) {
      // For historical blocks, we're more explicit about filtering
      filteredData = stratumData.filter(item => item.height === filterBlockHeight);
    }
    
    // Calculate the earliest timestamp to include based on time window
    const currentTimeMs = Date.now();
    const timeWindowMs = localTimeWindowRef.current * 1000; // Convert seconds to milliseconds
    
    // For historical data, don't apply cutoff time
    // For real-time data, use the time window for filtering
    const cutoffTimeMs = isHistoricalBlock ? 0 : currentTimeMs - timeWindowMs;
    
    // Prune old data to avoid memory growth, but only for real-time data
    const staleBeforeMs = isHistoricalBlock ? -Infinity : staleBefore(currentTimeMs, timeWindowMs);
    if (!isHistoricalBlock) {
      pruneOldData(cutoffTimeMs, staleBeforeMs);
    }

    // Special case for data with no results after filtering
    if (filteredData.length === 0) {
      return {
        points: [],
        poolInfo: {
          poolNames: [],
          cutoffTimeMs
        },
        domainInfo: {
          hasValidDomain: false,
          newestTimestamp: Date.now(),
          minTimestamp: 0,
          maxTimestamp: 0
        }
      };
    }
    
    // Collect pool names to assign colors and rankings
    const poolNames = new Set<string>();
    filteredData.forEach(item => {
      if (item.pool_name) {
        poolNames.add(item.pool_name);
      }
    });
    
    // Get current pools as array
    const currentPoolNames = Array.from(poolNames);
    
    // Create temporary data points for sorting calculation
    const tempDataForSorting = filteredData.map(item => ({
      poolName: item.pool_name || 'Unknown',
      timestamp: parseTimestamp(effectiveTimestamp(item, latencyAdjusted))
    }));
    
    // Apply sorting to current pool names
    const sortedCurrentPoolNames = sortPoolNames(currentPoolNames, tempDataForSorting as ChartDataPoint[]);
    
    // Update the allPoolNames state to include any new pools
    if (!isHistoricalBlock) {
      const newPools = sortedCurrentPoolNames.filter(name => !allPoolNames.includes(name));
      if (newPools.length > 0) {
        const updatedPoolNames = [...allPoolNames, ...newPools];
        setAllPoolNames(updatedPoolNames);
        
        // Also update rankings for new pools
        const updatedRankings = new Map(poolRankings);
        newPools.forEach((name, idx) => {
          updatedRankings.set(name, allPoolNames.length + idx + 1);
        });
        setPoolRankings(updatedRankings);
        
        // Update colors for all pools
        const updatedColors: PoolColorsMap = {...poolColors};
        updatedPoolNames.forEach(name => {
          if (!updatedColors[name]) {
            updatedColors[name] = stringToColor(name);
          }
        });
        setPoolColors(updatedColors);
        
        // Update max pool count for scaling calculations
        setMaxPoolCount(Math.max(maxPoolCount, updatedPoolNames.length));
      }
    } else {
      // For historical blocks, just use the current pools since we reset when switching blocks
      setAllPoolNames(sortedCurrentPoolNames);
      
      // Update rankings, colors for historical view
      const rankings = new Map<string, number>();
      const colors: PoolColorsMap = {};
      
      sortedCurrentPoolNames.forEach((name, idx) => {
        rankings.set(name, idx + 1);
        colors[name] = stringToColor(name);
      });
      
      setPoolRankings(rankings);
      setPoolColors(colors);
      setMaxPoolCount(Math.max(maxPoolCount, sortedCurrentPoolNames.length));
    }
    
    // Return pool info
    const poolInfo = {
      poolNames: sortedCurrentPoolNames,
      cutoffTimeMs
    };
    
    // Track min/max timestamps for domain calculation
    let minTimestamp = Number.MAX_SAFE_INTEGER;
    let maxTimestamp = 0;
    
    // Change detection is sequential per pool: each message must be compared
    // against the chronologically-previous message from the same pool. The
    // incoming batch may interleave pools, so group by pool and process each
    // pool's messages in timestamp order before mapping to chart points.
    const changeInfoByItem = new Map<StratumV1Data, TemplateChangeResult>();
    const itemsByPool = new Map<string, StratumV1Data[]>();
    filteredData.forEach(item => {
      const poolName = item.pool_name || 'Unknown';
      const list = itemsByPool.get(poolName);
      if (list) {
        list.push(item);
      } else {
        itemsByPool.set(poolName, [item]);
      }
    });
    const tracker = changeTrackerRef.current;
    itemsByPool.forEach(items => {
      // Receive order, not latency-adjusted time (that is for drawing; see TemplateChangeTracker).
      items.sort(byReceiveTime);
      items.forEach(item => {
        changeInfoByItem.set(item, tracker.process(item, { gapBefore: gapBeforeRef.current.has(item) }));
      });
    });

    // Transform the data for the chart
    const processedData = filteredData.map(item => {
      // Parse timestamp from the data
      const timestamp = parseTimestamp(effectiveTimestamp(item, latencyAdjusted));

      // Update min/max for domain calculation
      minTimestamp = Math.min(minTimestamp, timestamp);
      maxTimestamp = Math.max(maxTimestamp, timestamp);

      // Use current rankings or default to an evenly distributed value
      const poolName = item.pool_name || 'Unknown';
      const poolIndex = poolRankings.get(poolName) ||
        (sortedCurrentPoolNames.indexOf(poolName) + 1) || 1;

      const changeInfo = changeInfoByItem.get(item)!;
      const changeDisplay = getChangeTypeDisplay(changeInfo.changeTypes);
      
      // Get ASCII tag from coinbase script sig
      const asciiTag = getFormattedCoinbaseAsciiTag(
        item.coinbase1,
        item.extranonce1,
        item.extranonce2_length,
        item.coinbase2
      );
      
      return {
        timestamp,
        poolName,
        poolIndex,
        height: item.height,
        version: item.version,
        clean_jobs: item.clean_jobs,
        prev_hash: item.prev_hash,
        nbits: item.nbits,
        ntime: item.ntime,
        changeInfo,
        changeDisplay,
        asciiTag,
        // Fields needed for asciiTag calculation
        coinbase1: item.coinbase1,
        coinbase2: item.coinbase2,
        extranonce1: item.extranonce1,
        extranonce2_length: item.extranonce2_length
      };
    });
    
    // Real-time data: Update the pool data history and filter by time window
    if (!isHistoricalBlock) {
      // Store processed data in the pool history. A point is a duplicate only if it's the same message: same receive
      // time and the same change result (the tracker returns the same result object for the same message), so two
      // different templates received in the same microsecond are both kept.
      const touched = new Set<ChartDataPoint[]>();
      processedData.forEach(point => {
        let history = poolDataHistoryRef.current.get(point.poolName);
        if (!history) {
          history = [];
          poolDataHistoryRef.current.set(point.poolName, history);
        }
        let isDuplicate = false;
        for (let i = history.length - 1; i >= 0 && history[i].timestamp >= point.timestamp; i--) {
          if (history[i].timestamp === point.timestamp && history[i].changeInfo === point.changeInfo) {
            isDuplicate = true;
            break;
          }
        }
        if (!isDuplicate) {
          history.push(point);
          touched.add(history);
        }
      });
      // Keep oldest -> newest so newest renders last (on top) when points overlap.
      touched.forEach(history => history.sort((a, b) => a.timestamp - b.timestamp));

      // Collect points within the time window
      const resultPoints: ChartDataPoint[] = [];
      
      poolDataHistoryRef.current.forEach((history) => {
        // Include the point before the cutoff (also when nothing newer is in the window, #143) so the bar
        // straddling the left edge still has its starting point and scrolls off naturally
        resultPoints.push(...windowedHistory(history, cutoffTimeMs, staleBeforeMs));
      });

      // Global ordering: render oldest first, newest last for consistent overlap behavior.
      resultPoints.sort((a, b) => a.timestamp - b.timestamp);
      
      
      // Return domain information and filtered points
      return {
        points: resultPoints,
        poolInfo,
        domainInfo: {
          hasValidDomain: minTimestamp !== Number.MAX_SAFE_INTEGER,
          newestTimestamp: Math.max(maxTimestamp, Date.now()),
          minTimestamp,
          maxTimestamp
        }
      };
    }
    
    // For historical data: Use processed points directly
    processedData.sort((a, b) => a.timestamp - b.timestamp);
    return {
      points: processedData,
      poolInfo,
      domainInfo: {
        hasValidDomain: minTimestamp !== Number.MAX_SAFE_INTEGER && minTimestamp !== maxTimestamp,
        newestTimestamp: Math.max(maxTimestamp, Date.now()),
        minTimestamp,
        maxTimestamp
      }
    };
  }, [filterBlockHeight, parseTimestamp, pruneOldData, isHistoricalBlock, allPoolNames, maxPoolCount, poolColors, poolRankings, sortPoolNames, latencyAdjusted]);
  
  // Reset pool data history when block height changes
  useEffect(() => {
    poolDataHistoryRef.current.clear();
    needsRebuildRef.current = true;
    setChartData([]);
    // Reset change-detection baselines to prevent stale comparisons
    changeTrackerRef.current.reset();
  }, [filterBlockHeight]);

  // When the latency-adjustment toggle flips, previously plotted points keyed
  // by their old timestamps would coexist with recomputed ones; drop them and
  // rebuild from the shared buffer with the new timings. Historical blocks
  // fully rebuild via their own effect, so they don't need this reset.
  useEffect(() => {
    if (!isHistoricalBlock) {
      poolDataHistoryRef.current.clear();
      needsRebuildRef.current = true;
      setChartData([]);
      // Reset change-detection baselines to prevent stale comparisons
      changeTrackerRef.current.reset();
    }
  }, [latencyAdjusted, isHistoricalBlock]);
  
  // Feed realtime data from the shared template buffer (historical blocks use the direct approach above).
  // Normally only entries added since the last run are processed; a rebuild replays the buffer's window.
  useEffect(() => {
    if (paused || isHistoricalBlock) {
      return;
    }

    const windowS = localTimeWindowRef.current;
    if (
      lastEpochRef.current !== bufferEpoch ||
      lastWindowRef.current !== windowS
    ) {
      needsRebuildRef.current = true;
    }

    let batch;
    if (needsRebuildRef.current) {
      poolDataHistoryRef.current.clear();
      changeTrackerRef.current.reset();
      batch = chartWindow(bufferedTemplates, Date.now() - windowS * 1000);
      // Give each pool's first plotted template its predecessor, so its bar gets change colors instead of gray
      // (the primers are compared against, not plotted).
      for (const entry of changeTrackerPrimers(bufferedTemplates, batch, e => receiveTimeMs(e.data))) {
        changeTrackerRef.current.process(entry.data);
      }
    } else {
      const lastSeq = lastSeqRef.current;
      batch = bufferedTemplates.filter(entry => entry.seq > lastSeq);
    }

    needsRebuildRef.current = false;
    lastEpochRef.current = bufferEpoch;
    lastWindowRef.current = windowS;
    for (const entry of bufferedTemplates) {
      if (entry.seq > lastSeqRef.current) lastSeqRef.current = entry.seq;
    }

    if (batch.length === 0) {
      if (prefillSettled) {
        postPrefillEmptyRef.current = true;
        if (dimensionsRef.current.width > 0) setChartPerfReady(true);
      }
      return;
    }

    // Process the data to get the points within time window
    gapBeforeRef.current = new WeakSet(batch.filter(entry => entry.gapBefore).map(entry => entry.data));
    const result = processData(batch.map(entry => entry.data));

    if (prefillSettled) {
      if (result.points.length > 0) {
        postPrefillDataRef.current.add(result.points);
      } else {
        postPrefillEmptyRef.current = true;
        if (dimensionsRef.current.width > 0) setChartPerfReady(true);
      }
    }

    // Update time domain if we have valid data
    if (result.domainInfo.hasValidDomain) {
      // For real-time data, use the standard moving window approach
      const newDomain: [number, number] = [
        result.domainInfo.newestTimestamp - (localTimeWindowRef.current * 1000),
        result.domainInfo.newestTimestamp
      ];

      // Store in ref first; state (for UI rendering) below
      timeDomainRef.current = newDomain;
    }

    // Lower-priority UI update: the time domain, and the chart data if we have points
    startTransition(() => {
      if (result.domainInfo.hasValidDomain) setTimeDomain(timeDomainRef.current);
      if (result.points.length > 0) setChartData(result.points);
    });
  }, [bufferedTemplates, bufferEpoch, paused, isHistoricalBlock, processData, timeWindow, localTimeWindow, prefillSettled, setChartPerfReady]);

  
  return (
    <div 
      className="w-full h-full relative" 
      onMouseLeave={handleCanvasMouseLeave}
    >
      {/* Chart header with title and options - only show for non-historical blocks */}
      {!isHistoricalBlock && !hideHeader && (
        <div className="flex justify-between items-center mb-2">
          <h3 className="text-sm font-medium">Timing</h3>
          
          <div className="flex items-center gap-2">
            {/* Options menu */}
            <div ref={optionsMenuRef}>
              <button 
                onClick={toggleOptionsMenu}
                className="h-6 px-2 inline-flex items-center justify-center bg-opacity-20 bg-black dark:bg-white dark:bg-opacity-20 text-[10px] rounded-sm"
              >
                Options
              </button>
              
              {showOptionsMenu && (
                <div className="absolute right-0 mt-1 w-48 rounded-md shadow-lg bg-white dark:bg-gray-800 ring-1 ring-black ring-opacity-5 p-2 z-10">
                  <div className="space-y-3">
                    {/* Show last time control */}
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">Show last:</span>
                      <div className="flex items-center space-x-2">
                        <button 
                          onClick={() => adjustTimeWindow(-15)} 
                          className="w-5 h-5 flex items-center justify-center bg-gray-200 dark:bg-gray-700 rounded-sm"
                        >
                          −
                        </button>
                        <span className="text-xs w-8 text-center">{localTimeWindow}s</span>
                        <button 
                          onClick={() => adjustTimeWindow(15)} 
                          className="w-5 h-5 flex items-center justify-center bg-gray-200 dark:bg-gray-700 rounded-sm"
                        >
                          +
                        </button>
                      </div>
                    </div>
                    
                    {/* Show labels toggle */}
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">Show labels:</span>
                      <button
                        onClick={() => setLocalShowLabels(prev => !prev)}
                        className={`px-2 py-1 text-xs rounded ${
                          showLabels
                            ? 'bg-blue-500 text-white'
                            : 'bg-gray-200 dark:bg-gray-700'
                        }`}
                      >
                        {showLabels ? "On" : "Off"}
                      </button>
                    </div>
                    
                    {/* Pool sorting toggle - only show if not controlled externally */}
                    {propSortByTimeReceived === undefined && (
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium">Sort pools:</span>
                        <button
                          onClick={() => setLocalSortByTimeReceived(prev => !prev)}
                          className={`px-2 py-1 text-xs rounded ${
                            sortByTimeReceived
                              ? 'bg-blue-500 text-white'
                              : 'bg-gray-200 dark:bg-gray-700'
                          }`}
                        >
                          {sortByTimeReceived ? "Time" : "A-Z"}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            {headerRightControl}
          </div>
        </div>
      )}
      
      <div 
        ref={containerRef}
        className={`relative w-full ${isHistoricalBlock || hideHeader ? 'h-full' : 'h-[calc(100%-24px)]'}`}
        style={{ cursor: 'crosshair' }}
      >
        <canvas
          ref={canvasRef}
          className="w-full h-full bg-transparent"
          onMouseMove={handleCanvasMouseMove}
          onMouseLeave={handleCanvasMouseLeave}
        />
        {hoveredMarker && (
          <div
            role="tooltip"
            className="absolute pointer-events-none whitespace-nowrap bg-black/85 text-white px-1.5 py-0.5 rounded-sm shadow-xs z-10"
            style={{
              top: Math.round(16 * uiFontScale),
              left: hoveredMarker.x,
              transform: hoveredMarker.x > dimensions.width / 2 ? 'translateX(-100%)' : undefined,
              fontSize: `${Math.max(9, Math.round(11 * uiFontScale))}px`,
            }}
          >
            block {hoveredMarker.height - 1} found: first job on it at {formatUtcMillis(hoveredMarker.timestamp)} UTC
          </div>
        )}
      </div>
      
      {/* Fixed tooltip at the bottom of the chart */}
      {hoveredPoint && (
        <div className="absolute bottom-1 right-2 font-medium text-right bg-black/70 dark:bg-gray-800/90 p-1 rounded-sm shadow-xs z-10" style={{ fontSize: `${Math.max(7, Math.round(9 * uiFontScale))}px` }}>
          <span className="font-bold">{hoveredPoint.poolName}</span>
          {" | "}
          <span>Height: {hoveredPoint.height || 'N/A'}</span>
          <br />
          <span>Time: {formatMicroseconds(hoveredPoint.timestamp)}</span>
          {hoveredPoint.changeInfo?.changeDetails && (
            <>
              <br />
              <div className="text-gray-300 mt-1 whitespace-nowrap" style={{ fontSize: `${Math.max(6, Math.round(8 * uiFontScale))}px` }}>
                {statusNote(hoveredPoint.changeInfo) && (
                  <div className="mb-1 text-gray-400 whitespace-nowrap overflow-hidden">{statusNote(hoveredPoint.changeInfo)}</div>
                )}
                {hoveredPoint.changeInfo.changeDetails.auxPowHash && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">AuxPOW Old: {hoveredPoint.changeInfo.changeDetails.auxPowHash.old ? hoveredPoint.changeInfo.changeDetails.auxPowHash.old.substring(0, 16) + '...' : 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">AuxPOW New: {hoveredPoint.changeInfo.changeDetails.auxPowHash.new ? hoveredPoint.changeInfo.changeDetails.auxPowHash.new.substring(0, 16) + '...' : 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.merkleBranches && (
                  <div className="mb-1">
                    <div className="text-blue-300 whitespace-nowrap overflow-hidden">Merkle branches changed</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.cleanJobs && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Clean Jobs Old: {String(hoveredPoint.changeInfo.changeDetails.cleanJobs.old)}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Clean Jobs New: {String(hoveredPoint.changeInfo.changeDetails.cleanJobs.new)}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.prevHash != null && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Prev Hash Old: {hoveredPoint.changeInfo.changeDetails.prevHash.old ? hoveredPoint.changeInfo.changeDetails.prevHash.old.substring(0, 16) + '...' : 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Prev Hash New: {hoveredPoint.changeInfo.changeDetails.prevHash.new ? hoveredPoint.changeInfo.changeDetails.prevHash.new.substring(0, 16) + '...' : 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.height != null && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Height Old: {hoveredPoint.changeInfo.changeDetails.height.old}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Height New: {hoveredPoint.changeInfo.changeDetails.height.new}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.version && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Version Old: {hoveredPoint.changeInfo.changeDetails.version.old || 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Version New: {hoveredPoint.changeInfo.changeDetails.version.new || 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.nbits && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">nBits Old: {hoveredPoint.changeInfo.changeDetails.nbits.old || 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">nBits New: {hoveredPoint.changeInfo.changeDetails.nbits.new || 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.ntime && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">nTime Old: {hoveredPoint.changeInfo.changeDetails.ntime.old || 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">nTime New: {hoveredPoint.changeInfo.changeDetails.ntime.new || 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.extranonce2Length && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Extranonce2 Length Old: {hoveredPoint.changeInfo.changeDetails.extranonce2Length.old}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Extranonce2 Length New: {hoveredPoint.changeInfo.changeDetails.extranonce2Length.new}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.txVersion && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">TX Version Old: {hoveredPoint.changeInfo.changeDetails.txVersion.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">TX Version New: {hoveredPoint.changeInfo.changeDetails.txVersion.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.txLocktime && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">TX Locktime Old: {hoveredPoint.changeInfo.changeDetails.txLocktime.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">TX Locktime New: {hoveredPoint.changeInfo.changeDetails.txLocktime.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.inputSequence && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Input Sequence Old: {hoveredPoint.changeInfo.changeDetails.inputSequence.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Input Sequence New: {hoveredPoint.changeInfo.changeDetails.inputSequence.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.witnessNonce && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Witness Nonce Old: {hoveredPoint.changeInfo.changeDetails.witnessNonce.old || 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Witness Nonce New: {hoveredPoint.changeInfo.changeDetails.witnessNonce.new || 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.coinbaseAscii && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Coinbase ASCII Old: {hoveredPoint.changeInfo.changeDetails.coinbaseAscii.old || 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Coinbase ASCII New: {hoveredPoint.changeInfo.changeDetails.coinbaseAscii.new || 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.coinbaseOutputValue && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Output Value Old: {(hoveredPoint.changeInfo.changeDetails.coinbaseOutputValue.old / 100000000).toFixed(8)} BTC</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">Output Value New: {(hoveredPoint.changeInfo.changeDetails.coinbaseOutputValue.new / 100000000).toFixed(8)} BTC</div>
                    {(() => {
                      const { oldValues, newValues } = hoveredPoint.changeInfo.changeDetails.coinbaseOutputValue;
                      if (!oldValues || !newValues) return null;
                      const n = Math.max(oldValues.length, newValues.length);
                      let changed = 0;
                      for (let i = 0; i < n; i++) if (oldValues[i] !== newValues[i]) changed++;
                      return <div className="text-gray-400 whitespace-nowrap overflow-hidden">{changed} of {n} outputs changed value</div>;
                    })()}
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.coinbaseOutputs && (
                  <div className="mb-1">
                    <div className="text-orange-300 font-semibold mb-1">Output Structure Changed:</div>
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">Old: {hoveredPoint.changeInfo.changeDetails.coinbaseOutputs.old.length} output(s)</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">New: {hoveredPoint.changeInfo.changeDetails.coinbaseOutputs.new.length} output(s)</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.auxPowMerkleSize && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">AuxPOW Merkle Size Old: {hoveredPoint.changeInfo.changeDetails.auxPowMerkleSize.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">AuxPOW Merkle Size New: {hoveredPoint.changeInfo.changeDetails.auxPowMerkleSize.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.auxPowNonce && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">AuxPOW Nonce Old: {hoveredPoint.changeInfo.changeDetails.auxPowNonce.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">AuxPOW Nonce New: {hoveredPoint.changeInfo.changeDetails.auxPowNonce.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.scriptSigData && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">ScriptSig Data Old: {diffWindow(hoveredPoint.changeInfo.changeDetails.scriptSigData.old, hoveredPoint.changeInfo.changeDetails.scriptSigData.new)[0] || 'none'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">ScriptSig Data New: {diffWindow(hoveredPoint.changeInfo.changeDetails.scriptSigData.old, hoveredPoint.changeInfo.changeDetails.scriptSigData.new)[1] || 'none'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.scriptSigTime && (
                  <div className="mb-1">
                    <div className="text-red-300 whitespace-nowrap overflow-hidden">ScriptSig Time Old: {hoveredPoint.changeInfo.changeDetails.scriptSigTime.old ?? 'N/A'}</div>
                    <div className="text-green-300 whitespace-nowrap overflow-hidden">ScriptSig Time New: {hoveredPoint.changeInfo.changeDetails.scriptSigTime.new ?? 'N/A'}</div>
                  </div>
                )}
                {hoveredPoint.changeInfo.changeTypes.includes(TemplateChangeType.SESSION) && (
                  <div className="mb-1 text-yellow-300 whitespace-nowrap overflow-hidden">New connection session (extranonce1 changed)</div>
                )}
                {hoveredPoint.changeInfo?.changeDetails.opReturnProtocols && hoveredPoint.changeInfo.changeDetails.opReturnProtocols.changed.length > 0 && (
                  <div className="mb-1">
                    <div className="text-purple-300 font-semibold mb-1">OP_RETURN Protocol Changes:</div>
                    {hoveredPoint.changeInfo.changeDetails.opReturnProtocols.changed.map((protocol, index) => {
                      const oldData = hoveredPoint.changeInfo?.changeDetails.opReturnProtocols?.old.get(protocol);
                      const newData = hoveredPoint.changeInfo?.changeDetails.opReturnProtocols?.new.get(protocol);
                      
                      // Helper function to get key display value for different protocols
                      const getDisplayValue = (data: { details?: Record<string, unknown>; dataHex?: string; value?: number } | undefined) => {
                        if (!data) return 'N/A';
                        
                        // For WitnessCommitment, show dataHex if no details
                        if (protocol === 'WitnessCommitment' && !data.details && data.dataHex) {
                          return data.dataHex.substring(0, 16) + '...';
                        }
                        
                        if (!data.details) return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'N/A';
                        
                        switch (protocol) {
                          case 'RSK Block':
                            return (data.details.rskBlockHash as string)?.substring(0, 16) + '...' || 'N/A';
                          case 'CoreDAO':
                            return (data.details.validatorAddress as string)?.substring(0, 20) + '...' || 'N/A';
                          case 'Syscoin':
                            return (data.details.relatedHash as string)?.substring(0, 16) + '...' || 'N/A';
                          case 'Hathor Network':
                            return (data.details.auxBlockHash as string)?.substring(0, 16) + '...' || 'N/A';
                          case 'ExSat':
                            return (data.details.synchronizerAccount as string) || 'N/A';
                          case 'Omni':
                            return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'Empty';
                          case 'Runestone':
                            return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'Empty';
                          case 'WitnessCommitment':
                            return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'Empty';
                          case 'Stacks Block Commit':
                            return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'Empty';
                          case 'BIP47 Payment Code':
                            return data.dataHex ? data.dataHex.substring(0, 16) + '...' : 'Empty';
                          default:
                            const keys = Object.keys(data.details);
                            return keys.length > 0 ? `${keys.length} fields` : 'Empty';
                        }
                      };
                      
                      return (
                        <div key={index} className="mb-1">
                          <div className="text-cyan-300 font-medium">{protocol}:</div>
                          {!oldData && newData && (
                            <div className="text-green-300 whitespace-nowrap overflow-hidden">  Added: {getDisplayValue(newData)}</div>
                          )}
                          {oldData && !newData && (
                            <div className="text-red-300 whitespace-nowrap overflow-hidden">  Removed: {getDisplayValue(oldData)}</div>
                          )}
                          {oldData && newData && (
                            <>
                              {getDisplayValue(oldData) !== getDisplayValue(newData) ? (
                                <>
                                  <div className="text-red-300 whitespace-nowrap overflow-hidden">  Old: {getDisplayValue(oldData)}</div>
                                  <div className="text-green-300 whitespace-nowrap overflow-hidden">  New: {getDisplayValue(newData)}</div>
                                </>
                              ) : (
                                <>
                                  {/* The summary is the same: show where the script (or its value) differs */}
                                  <div className="text-red-300 whitespace-nowrap overflow-hidden">  Old: {diffWindow(oldData.script, newData.script)[0]}{oldData.value !== newData.value ? ` (${oldData.value} sat)` : ''}</div>
                                  <div className="text-green-300 whitespace-nowrap overflow-hidden">  New: {diffWindow(oldData.script, newData.script)[1]}{oldData.value !== newData.value ? ` (${newData.value} sat)` : ''}</div>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {hoveredPoint.changeInfo.changeDetails.otherChanges && hoveredPoint.changeInfo.changeDetails.otherChanges.length > 0 && (
                  <div className="mb-1">
                    <div className="text-yellow-300 font-semibold mb-1">Other Changes:</div>
                    {hoveredPoint.changeInfo.changeDetails.otherChanges.map((change, index) => (
                      <div key={index} className="mb-1">
                        <div className="text-red-300 whitespace-nowrap overflow-hidden">{change.field} Old: {String(change.old)}</div>
                        <div className="text-green-300 whitespace-nowrap overflow-hidden">{change.field} New: {String(change.new)}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
      
      {/* Change indicators legend in footer, below the x-axis so it never overlaps chart rows */}
      <div ref={legendRef} className="absolute bottom-0.5 left-2 group z-20">
        <button
          type="button"
          onClick={() => setShowLegend(prev => !prev)}
          aria-expanded={showLegend}
          aria-controls="change-legend"
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium shadow-sm bg-white/90 text-gray-800 ring-1 ring-gray-300 hover:bg-white dark:bg-gray-800/90 dark:text-gray-100 dark:ring-gray-600 dark:hover:bg-gray-700"
          style={{ fontSize: `${Math.max(11, Math.round(12 * uiFontScale))}px` }}
        >
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
          Legend
        </button>
        {/* pb-1 (not mb-1) so the hover area has no gap between button and panel */}
        <div
          id="change-legend"
          role="dialog"
          aria-label="Change indicator legend"
          className={`${showLegend ? 'block' : 'hidden group-hover:block'} absolute bottom-full left-0 pb-1 z-30`}
        >
          <div
            className="bg-black/95 text-white p-3 rounded-lg shadow-xl min-w-max"
            style={{ fontSize: `${Math.max(11, Math.round(12 * uiFontScale))}px` }}
          >
            {/* width 0 + min-width 100%: these lines wrap to the width of the columns below instead of widening the box */}
            <div className="mb-2 text-gray-300 space-y-1" style={{ width: 0, minWidth: '100%' }}>
              <div>Same colour = the same change (identical new values of the changed fields). Different colours don&apos;t prove different transactions.</div>
              <div>Vertical lines: a block found, labelled with its height, at the first job built on it. Bars often line up after a block because pools restart their refresh timers; that alone isn&apos;t coordination.</div>
              <div>Letters on each bar show what changed since that pool&apos;s previous job. Changes on almost every job (nTime, output values, witness commitment, coinbase text and other scriptSig data) aren&apos;t drawn; hover a bar to see them.</div>
            </div>
            <div className="flex flex-row gap-6">
              <div className="flex flex-col space-y-0.5">
                <div className="font-bold mb-1 text-blue-300 text-center">Core Fields</div>
                <div><span className="font-mono font-bold">A</span> - AuxPOW hash</div>
                <div><span className="font-mono font-bold">M</span> - Merkle branches</div>
                <div><span className="font-mono font-bold">C</span> - Clean jobs</div>
                <div><span className="font-mono font-bold">P</span> - Prev hash</div>
                <div><span className="font-mono font-bold">H</span> - Height</div>
                <div><span className="font-mono font-bold">V</span> - Version</div>
                <div><span className="font-mono font-bold">N</span> - nBits</div>
                <div><span className="font-mono font-bold">E</span> - Extranonce2 length</div>
                <div><span className="font-mono font-bold">R</span> - New connection session</div>
                <div><span className="font-mono font-bold">O</span> - Other coinbase change</div>
              </div>
              <div className="flex flex-col space-y-0.5">
                <div className="font-bold mb-1 text-green-300 text-center">Transaction Fields</div>
                <div><span className="font-mono font-bold">X</span> - TX version</div>
                <div><span className="font-mono font-bold">L</span> - TX locktime</div>
                <div><span className="font-mono font-bold">I</span> - Input sequence</div>
                <div><span className="font-mono font-bold">W</span> - Witness nonce</div>
                <div><span className="font-mono font-bold">U</span> - Output structure</div>
                <div><span className="font-mono font-bold">K</span> - AuxPOW merkle size</div>
                <div><span className="font-mono font-bold">J</span> - AuxPOW nonce</div>
              </div>
              <div className="flex flex-col space-y-0.5">
                <div className="font-bold mb-1 text-yellow-300 text-center">OP_RETURN Protocols</div>
                <div><span className="font-mono font-bold">R̶</span> - RSK Block</div>
                <div><span className="font-mono font-bold">C̶</span> - CoreDAO</div>
                <div><span className="font-mono font-bold">S̶</span> - Syscoin</div>
                <div><span className="font-mono font-bold">H̶</span> - Hathor Network</div>
                <div><span className="font-mono font-bold">E̶</span> - ExSat</div>
                <div><span className="font-mono font-bold">O̶</span> - Omni</div>
                <div><span className="font-mono font-bold">U̶</span> - Runestone</div>
                <div><span className="font-mono font-bold">W̶</span> - WitnessCommitment</div>
                <div><span className="font-mono font-bold">T̶</span> - Stacks Block</div>
                <div><span className="font-mono font-bold">B̶</span> - BIP47 Payment</div>
                <div><span className="font-mono font-bold">Ö̶</span> - OCB1</div>
                <div><span className="font-mono font-bold">Ø̶</span> - Empty OP_RETURN</div>
                <div><span className="font-mono font-bold">Ω̶</span> - Unknown OP_RETURN</div>
                <div><span className="inline-block w-3 h-3 bg-gray-400 rounded-full mr-1"></span> - No drawn change (hover for why)</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// Wrap with React.memo to prevent unnecessary re-renders
const RealtimeChart = React.memo(RealtimeChartBase);

export default RealtimeChart; 
