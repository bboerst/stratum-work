"use client";

import React, { createContext, useContext, ReactNode, useState, useEffect, useRef, useCallback } from "react";

import { useDataStream, type PoolBurst } from "./useDataStream";
import { DEFAULT_STREAM_ENDPOINT } from "./streamEndpoint";
import { StreamData, StreamDataType, StratumV1Data } from "./types";
import { usePathname } from "next/navigation";
import { BufferedTemplate, TemplateBuffer } from "./templateBuffer";
import { PREFILL_WINDOW_MS, PrefillCoordinator, prefillTemplateBuffer } from "./prefill";
import { GapBackfill } from "./gapBackfill";
import { fetchWithRetry } from "./fetchRetry";
import { configureTxApi } from "./txFeeRates";
import type { TxApiConfig } from "./txApiConfig";
import { ConnectionRow, ConnectionRows } from "./connectionRows";
import { ClientDivergenceStore, type DivergenceConnection } from "./streamDivergence";
import { usePerfGate, usePerfGateHandle } from "./perfReady";

interface DataStreamContextType {
  data: StreamData[];
  isConnected: boolean;
  clearData: () => void;
  setPaused: (value: boolean | ((prev: boolean) => boolean)) => void;
  paused: boolean;
  filterByType: (type: StreamDataType) => StreamData[];
  setDataTypes: (types: StreamDataType[]) => void;
  activeDataTypes: StreamDataType[];
  latestMessagesByPool: { [poolName: string]: StratumV1Data };
  burstsByPool: { [poolName: string]: PoolBurst };
}

const DataStreamContext = createContext<DataStreamContextType | undefined>(undefined);

/**
 * The part of the stream context that changes rarely (connection, pause, bursts). Components that need only these
 * read useStreamStatus(), so they don't re-render on every stream flush the way useGlobalDataStream() consumers do.
 */
export type StreamStatusContextType = Pick<
  DataStreamContextType,
  "isConnected" | "paused" | "setPaused" | "setDataTypes" | "activeDataTypes" | "burstsByPool"
> & {
  /** The realtime table's "Connections: All" setting (#321): off by default, kept in this browser. */
  allConnections: boolean;
  setAllConnections: (on: boolean) => void;
};

/** localStorage key of the "Connections: All" setting. */
const ALL_CONNECTIONS_KEY = "connectionsAll";

const StreamStatusContext = createContext<StreamStatusContextType | undefined>(undefined);

export type PrefillStatus = "pending" | "loading" | "loaded" | "disabled" | "error";

/** A render-time snapshot of the shared template buffer (lib/templateBuffer.ts, #130). */
export interface TemplateBufferSnapshot {
  /** Buffered Bitcoin templates, oldest first. */
  entries: BufferedTemplate[];
  version: number;
  /** Changes when entries arrived out of order; incremental consumers rebuild from `entries`. */
  epoch: number;
  tipHeight: number | null;
  currentHeight: number | null;
  prefill: { status: PrefillStatus; count: number };
}

const TemplateBufferContext = createContext<TemplateBufferSnapshot | undefined>(undefined);

/**
 * The realtime table's extra rows (#321, lib/connectionRows.ts): each pool's other connections whose latest work
 * matches no other connection's. Separate from the template buffer, which stays one stream per pool.
 */
export interface ConnectionRowsSnapshot {
  version: number;
  byPool: Map<string, ConnectionRow[]>;
  letterOf: (pool: string, site?: string, replica?: string) => string | undefined;
  /** Lightweight per-pool divergence summaries in "Connections: One" mode (#356). */
  divergenceByPool: Map<string, DivergenceConnection[]>;
}

const ConnectionRowsContext = createContext<ConnectionRowsSnapshot | undefined>(undefined);

/** How often expired connection rows are dropped and the rows published. */
const CONNECTION_ROWS_MS = 1_000;

/**
 * Coalesce stream messages and buffer updates so a burst of stream messages costs one re-render: the stream state
 * (recent messages, latest per pool) and the template buffer snapshot are applied together, at most this often.
 */
const BUFFER_NOTIFY_MS = 150;


interface RuntimeConfig {
  streamEndpoint?: string;
  historicalDataEnabled?: boolean;
  txApi?: Partial<TxApiConfig>;
}

export function DataStreamProvider({ children }: { children: ReactNode }) {
  // Track paused state globally - starts unpaused and resets on navigation
  const [paused, setPaused] = useState(false);
  const [streamEndpoint, setStreamEndpoint] = useState<string | null>(null);
  const [historicalDataEnabled, setHistoricalDataEnabled] = useState<boolean | null>(null);
  const pathname = usePathname();

  // Shared template buffer: lives here so it survives switching between visuals (#130).
  const [buffer] = useState(() => new TemplateBuffer());
  const [prefillResult, setPrefillResult] = useState<{ status: PrefillStatus; count: number } | null>(null);
  const prefill = React.useMemo<{ status: PrefillStatus; count: number }>(() => {
    if (historicalDataEnabled === null) return { status: "pending", count: 0 };
    if (!historicalDataEnabled) return { status: "disabled", count: 0 };
    return prefillResult ?? { status: "loading", count: 0 };
  }, [historicalDataEnabled, prefillResult]);
  const [bufferSnapshot, setBufferSnapshot] = useState<Omit<TemplateBufferSnapshot, "prefill">>(() => ({
    entries: [], version: 0, epoch: 0, tipHeight: null, currentHeight: null,
  }));
  // Buffer version last published to the snapshot
  const publishedVersionRef = useRef(-1);

  const publishBuffer = useCallback(() => {
    publishedVersionRef.current = buffer.version;
    setBufferSnapshot({
      entries: buffer.entries(),
      version: buffer.version,
      epoch: buffer.epoch,
      tipHeight: buffer.tipHeight,
      currentHeight: buffer.currentHeight,
    });
  }, [buffer]);

  // Feed the buffer from the stream. useDataStream only calls this for messages that pass the pause check; the
  // snapshot is published in the stream's next flush (handleStreamFlush), in the same render as the stream state.
  const handleStreamMessage = useCallback((item: StreamData) => {
    if (item.type === StreamDataType.STRATUM_V1) {
      buffer.add([item.data], undefined, { live: true });
    } else if (item.type === StreamDataType.BLOCK) {
      buffer.setTip(item.data?.height);
    }
  }, [buffer]);

  // Other connections' distinct work (?connections=all, only while the setting is on): its own store, published on a
  // timer.
  // Read once on the client (nothing rendered depends on it before the stream and pre-fill have data).
  const [allConnections, setAllConnectionsState] = useState(() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem(ALL_CONNECTIONS_KEY) === "true";
    } catch {
      return false;   // storage unavailable: off
    }
  });
  const [connectionRows] = useState(() => new ConnectionRows());
  const [divergenceStore] = useState(() => new ClientDivergenceStore());
  const letterOf = useCallback(
    (pool: string, site?: string, replica?: string) => connectionRows.letterOf(pool, site, replica), [connectionRows]);
  const [connectionsSnapshot, setConnectionsSnapshot] = useState<ConnectionRowsSnapshot>(
    () => ({ version: -1, byPool: new Map(), letterOf, divergenceByPool: new Map() }));
  const publishConnections = useCallback(() => {
    const version = connectionRows.version + divergenceStore.version;
    setConnectionsSnapshot(prev => (prev.version === version ? prev : {
      version,
      byPool: connectionRows.byPool(),
      letterOf,
      divergenceByPool: divergenceStore.byPool(),
    }));
  }, [connectionRows, divergenceStore, letterOf]);
  const allConnectionsRef = useRef(allConnections);
  const setAllConnections = useCallback((on: boolean) => {
    allConnectionsRef.current = on;
    setAllConnectionsState(on);
    if (on) divergenceStore.clear();
    else connectionRows.clear();
    publishConnections();
    try {
      localStorage.setItem(ALL_CONNECTIONS_KEY, on ? "true" : "false");
    } catch {
      // storage unavailable: this page only
    }
  }, [connectionRows, divergenceStore, publishConnections]);
  useEffect(() => {
    if (paused) return;
    const immediate = setTimeout(publishConnections, 0);
    const id = setInterval(() => {
      connectionRows.prune(Date.now());
      publishConnections();
    }, CONNECTION_ROWS_MS);
    return () => {
      clearTimeout(immediate);
      clearInterval(id);
    };
  }, [paused, connectionRows, publishConnections]);
  const handleConnectionMessage = useCallback((m: Record<string, unknown>) => {
    if (m.type === 'connection_divergence') {
      divergenceStore.applyStream(m);
      return;
    }
    connectionRows.applyStream(m, Date.now());
  }, [connectionRows, divergenceStore]);
  const onPrefillConnections = useCallback(
    (body: Parameters<ConnectionRows["applyPrefill"]>[0]) => connectionRows.applyPrefill(body, Date.now()), [connectionRows]);

  const handleStreamGap = useCallback((poolName?: string, reason?: 'disconnect' | 'pause' | 'burst') => {
    // A throttled burst still marks gapBefore (change detection must not compare across skipped templates),
    // but must not trigger GapBackfill: re-reading /api/realtime-prefill on bursts bypasses the server flood
    // throttle (#105) and loops re-reads while a pool bursts (#358).
    buffer.markGap(poolName, { backfill: reason !== 'burst' });
    // A pool's own gap (a throttled burst) doesn't touch other connections' messages; any other gap may have.
    if (poolName === undefined) {
      connectionRows.gap();
      divergenceStore.handleGap(poolName, reason);
    }
  }, [buffer, connectionRows, divergenceStore]);

  // Re-read history after gaps (lib/gapBackfill.ts). Refs, so the stream callbacks stay stable.
  const historicalRef = useRef(false);
  const pausedRef = useRef(false);
  const backfillRef = useRef<GapBackfill | null>(null);
  useEffect(() => {
    const backfill = new GapBackfill({
      read: async () => {
        const withConnections = allConnectionsRef.current;
        await prefillTemplateBuffer(buffer, {
          historicalDataEnabled: true,
          onConnections: withConnections
            ? body => { if (allConnectionsRef.current) onPrefillConnections(body); }
            : undefined,
        });
        publishBuffer();
        if (withConnections && allConnectionsRef.current) publishConnections();
      },
      pending: () => buffer.pendingGaps(PREFILL_WINDOW_MS),
      gapVersion: () => buffer.gapVersion,
      canRun: () => !pausedRef.current && !document.hidden,
    });
    backfillRef.current = backfill;
    return () => backfill.dispose();
  }, [buffer, publishBuffer, publishConnections, onPrefillConnections]);
  const scheduleBackfill = useCallback(() => {
    if (historicalRef.current) backfillRef.current?.notify();
  }, []);

  const handleStreamFlush = useCallback(() => {
    if (buffer.version !== publishedVersionRef.current) publishBuffer();
    scheduleBackfill();
  }, [buffer, publishBuffer, scheduleBackfill]);

  useEffect(() => {
    let cancelled = false;

    const loadRuntimeConfig = async () => {
      try {
        const response = await fetchWithRetry("/api/runtime-config", { cache: "no-store" });
        if (!response.ok) throw new Error(`Runtime config request failed: ${response.status}`);

        const config = await response.json() as RuntimeConfig;
        if (!cancelled) {
          setStreamEndpoint(config.streamEndpoint || DEFAULT_STREAM_ENDPOINT);
          setHistoricalDataEnabled(config.historicalDataEnabled === true);
          configureTxApi(config.txApi);
        }
      } catch (error) {
        console.error("Error loading runtime config", error);
        if (!cancelled) {
          setStreamEndpoint(DEFAULT_STREAM_ENDPOINT);
          // Without the config we can't tell whether history is enabled; skip the pre-fill (today's behavior).
          setHistoricalDataEnabled(false);
          configureTxApi(null);   // fee rates: the previous behavior (mempool.space)
        }
      }
    };

    loadRuntimeConfig();

    return () => {
      cancelled = true;
    };
  }, []);
  
  // Perf readiness (#362): the global history pre-fill runs on every page, so wait for it before ending load.
  usePerfGate("prefill", prefill.status !== "pending" && prefill.status !== "loading");
  const setConnectionsPrefillReady = usePerfGateHandle("connections-prefill");

  // Coordinates the initial history pre-fill (#130) and the "Connections: All" pre-fill (#321, #358) so an initial
  // load with Connections on makes one `?connections=all` request instead of two, while keeping the `#362` gates accurate.
  const prefillCoordinatorRef = useRef<PrefillCoordinator | null>(null);
  useEffect(() => {
    let disposed = false;
    const coordinator = new PrefillCoordinator(allConnectionsRef.current, {
      fetchPrefill: async (includeConnections) => {
        const result = await prefillTemplateBuffer(buffer, {
          historicalDataEnabled: true,
          onConnections: includeConnections
            ? body => { if (!disposed && allConnectionsRef.current) onPrefillConnections(body); }
            : undefined,
        });
        if (!disposed) {
          publishBuffer();
          if (includeConnections && allConnectionsRef.current) publishConnections();
        }
        return result;
      },
      onInitialResult: result => setPrefillResult(result),
      onConnectionsReady: ready => setConnectionsPrefillReady(ready),
      onConnectionsClear: () => connectionRows.clear(),
      onDivergenceClear: () => divergenceStore.clear(),
      onBackfillNotify: scheduleBackfill,
      onError: (kind, error) => {
        console.error(
          kind === "initial" ? "Error pre-filling realtime data" : "Error pre-filling the connections' state",
          error,
        );
      },
    });
    prefillCoordinatorRef.current = coordinator;
    return () => {
      disposed = true;
      coordinator.dispose();
      if (prefillCoordinatorRef.current === coordinator) prefillCoordinatorRef.current = null;
    };
  }, [buffer, connectionRows, divergenceStore, onPrefillConnections, publishBuffer, publishConnections, scheduleBackfill, setConnectionsPrefillReady]);

  useEffect(() => {
    if (historicalDataEnabled === null) return;
    historicalRef.current = historicalDataEnabled;
    prefillCoordinatorRef.current?.setHistorical(historicalDataEnabled);
  }, [historicalDataEnabled]);

  useEffect(() => {
    allConnectionsRef.current = allConnections;
    prefillCoordinatorRef.current?.setAllConnections(allConnections);
  }, [allConnections]);

  // Auto-resume (unpause) on page navigation: reset while rendering the new route (React's "adjust state when a
  // prop changes" pattern), so no frame of the new page renders paused
  const [pausePathname, setPausePathname] = useState(pathname);
  if (pathname !== pausePathname) {
    setPausePathname(pathname);
    setPaused(false);
  }
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);
  
  // Track which data types to subscribe to
  const [dataTypes, setDataTypes] = useState<StreamDataType[]>(Object.values(StreamDataType));
  
  // Create a single instance of the data stream
  const dataStream = useDataStream({
    endpoint: streamEndpoint ?? undefined,
    enabled: streamEndpoint !== null,
    paused,
    dataTypes,
    onMessage: handleStreamMessage,
    coalesceMs: BUFFER_NOTIFY_MS,
    onFlush: handleStreamFlush,
    onGap: handleStreamGap,
    connectionsMode: allConnections ? 'all' : 'summary',
    onConnectionMessage: handleConnectionMessage,
  });
  const { data, isConnected, clearData, filterByType, latestMessagesByPool, burstsByPool } = dataStream;

  // Combine the data stream with the paused state. Memoized, so consumers re-render only when a field changes.
  const value = React.useMemo<DataStreamContextType>(() => ({
    data,
    isConnected,
    clearData,
    filterByType,
    latestMessagesByPool,
    burstsByPool,
    setPaused,
    paused,
    setDataTypes,
    activeDataTypes: dataTypes,
  }), [data, isConnected, clearData, filterByType, latestMessagesByPool, burstsByPool, paused, dataTypes]);

  const statusValue = React.useMemo<StreamStatusContextType>(() => ({
    isConnected,
    paused,
    setPaused,
    setDataTypes,
    activeDataTypes: dataTypes,
    burstsByPool,
    allConnections,
    setAllConnections,
  }), [isConnected, paused, dataTypes, burstsByPool, allConnections, setAllConnections]);

  const templateBufferValue = React.useMemo<TemplateBufferSnapshot>(
    () => ({ ...bufferSnapshot, prefill }),
    [bufferSnapshot, prefill],
  );

  return (
    <DataStreamContext.Provider value={value}>
      <StreamStatusContext.Provider value={statusValue}>
        <TemplateBufferContext.Provider value={templateBufferValue}>
          <ConnectionRowsContext.Provider value={connectionsSnapshot}>
            {children}
          </ConnectionRowsContext.Provider>
        </TemplateBufferContext.Provider>
      </StreamStatusContext.Provider>
    </DataStreamContext.Provider>
  );
}

export function useGlobalDataStream() {
  const context = useContext(DataStreamContext);
  if (context === undefined) {
    throw new Error("useGlobalDataStream must be used within a DataStreamProvider");
  }
  return context;
}

/** Connection, pause and burst state only: doesn't re-render on every stream flush (see StreamStatusContextType). */
export function useStreamStatus() {
  const context = useContext(StreamStatusContext);
  if (context === undefined) {
    throw new Error("useStreamStatus must be used within a DataStreamProvider");
  }
  return context;
}

/** The shared, bounded buffer of recent templates that the realtime visuals read from (#130). */
export function useTemplateBuffer() {
  const context = useContext(TemplateBufferContext);
  if (context === undefined) {
    throw new Error("useTemplateBuffer must be used within a DataStreamProvider");
  }
  return context;
}

/** Other connections' distinct work for the realtime table (#321); empty until the stream or pre-fill has some. */
export function useConnectionRows() {
  const context = useContext(ConnectionRowsContext);
  if (context === undefined) {
    throw new Error("useConnectionRows must be used within a DataStreamProvider");
  }
  return context;
}
