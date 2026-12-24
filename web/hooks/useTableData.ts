import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useStreamStatus } from '@/lib/DataStreamContext';
import { StratumV1Data, StreamDataType } from '@/lib/types';
import { SortedRow, SortConfig, SortDirection } from '@/types/tableTypes';
import { formatCoinbaseRaw } from '@/utils/formatters';
import { effectiveTimestamp } from '@/utils/latency';
import { useLatencyAdjusted } from '@/components/TimingDisplayContext';
import type { TimingVisualKey } from '@/components/TimingDisplayContext';
import { 
    computeCoinbaseOutputValue, 
    computeFirstTransaction, 
    EMPTY_TEMPLATE,
    computeCoinbaseOutputs, 
    fetchFeeRates, 
    clearCoinbaseFromCaches, 
    isRequestInFlight, 
    markRequestInFlight, 
    clearRequestInFlight,
    getFormattedCoinbaseAsciiTag,
    reportParseFailure,
} from '@/utils/bitcoinUtils';
import { sortRowsByKey } from '@/utils/sortUtils';
import { templateTimeMs } from '@/lib/txFeeRates';
import { decodeMergeMining, diffMergeMining, formatMergeMiningChange, MergeMiningSummary } from '@/utils/mergeMining';
import { rateLimitedMessage } from "@/lib/rateLimited";

// Merge-mining summary of a template, and how it differs from the same pool's previous template (#42).
interface MergeMiningState {
  raw: string; // the coinbase this state is for
  summary: MergeMiningSummary;
  change: string; // "" for a pool's first template, "unchanged", or e.g. "+Syscoin AuxPoW RSK"
  setChanged: boolean; // chains added or removed (or the AuxPoW tree size changed)
}

function mergeMiningSummaryOf(
  t: Pick<StratumV1Data, 'coinbase1' | 'extranonce1' | 'extranonce2_length' | 'coinbase2'>
): MergeMiningSummary {
  return decodeMergeMining(t.coinbase1, t.extranonce1 || '', Number(t.extranonce2_length), t.coinbase2).summary;
}

function nextMergeMiningState(prev: MergeMiningState | undefined, raw: string, summary: MergeMiningSummary): MergeMiningState {
  if (!prev) return { raw, summary, change: '', setChanged: false };
  if (prev.raw === raw) return prev;
  const diff = diffMergeMining(prev.summary, summary);
  return { raw, summary, change: formatMergeMiningChange(diff) || 'unchanged', setChanged: diff.setChanged };
}

function mergeMiningFields(state: MergeMiningState | undefined) {
  return {
    mergeMining: state?.summary.label ?? '',
    mergeMiningChange: state?.change ?? '',
    mergeMiningSetChanged: state?.setChanged ?? false,
  };
}

// Constants for pagination
const ITEMS_PER_PAGE = 50;

// Hook for managing the table data
/** A realtime row's key: the pool, or the pool and connection for another connection's extra row (#321). */
export function realtimeRowKey(row: { pool_name: string; connection?: string }): string {
  return row.connection ? `${row.pool_name}\0${row.connection}` : row.pool_name;
}

export function useTableData(
  stratumV1Data: StratumV1Data[],
  paused: boolean,
  filterBlockHeight?: number,
  latencySettingKey: TimingVisualKey = 'table'
) {
  const [latencyAdjusted] = useLatencyAdjusted(latencySettingKey);
  const { allConnections } = useStreamStatus();

  // State for the table rows
  const [rows, setRows] = useState<StratumV1Data[]>([]);
  
  // Add a ref to track the latest data for each pool at the current height
  const latestPoolDataRef = useRef<Map<string, StratumV1Data>>(new Map());
  const currentHeightRef = useRef<number | null>(null);

  // Track each pool's current coinbaseRaw, so we know when it changes
  const poolCoinbaseMap = useRef<Map<string, string>>(new Map());

  // Each pool's merge-mining state, updated as its templates arrive
  const mergeMiningByPool = useRef<Map<string, MergeMiningState>>(new Map());
  // Row objects reused while their inputs are unchanged (see computedRowsBase). WeakMaps: entries go with the
  // templates they're keyed on.
  const baseRowCache = useRef(
    new WeakMap<StratumV1Data, { latencyAdjusted: boolean; mm: MergeMiningState | undefined; row: Omit<SortedRow, 'feeRateComputed'> }>()
  );
  const feeRowCache = useRef(new WeakMap<object, { fee: unknown; row: SortedRow }>());
  // Templates the stream effect below has already folded into the caches
  const processedTemplates = useRef(new WeakSet<StratumV1Data>());

  // Add state for filtered data and loading
  const [filteredData, setFilteredData] = useState<SortedRow[]>([]);
  const [isFiltering, setIsFiltering] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // why a past height's templates couldn't be read (the per-client limit, lib/heightRateLimit.ts), else null
  const [loadError, setLoadError] = useState<string | null>(null);
  const fetchInProgress = useRef(false);

  // Raw records fetched for a historical block; SortedRows are derived from
  // these separately so toggling latency adjustment never refetches
  const [historicalRawItems, setHistoricalRawItems] = useState<StratumV1Data[]>([]);
  const [historicalFetchedHeight, setHistoricalFetchedHeight] = useState<number | null>(null);
  const [historicalSettledHeight, setHistoricalSettledHeight] = useState<number | null>(null);

  // Cached fee rates: txid -> (fee rate or "not found"/"error")
  const [feeRateMap, setFeeRateMap] = useState<{ [txid: string]: number | string }>({});

  // Ref mirror of feeRateMap so the historical derive effect can seed rows
  // with already-resolved rates without depending on the map itself
  const feeRateMapRef = useRef(feeRateMap);
  useEffect(() => {
    feeRateMapRef.current = feeRateMap;
  }, [feeRateMap]);

  // Track if this is the first update for filtered data
  const isFirstFilteredDataRun = useRef(true);

  // State for pagination
  const [allData, setAllData] = useState<SortedRow[]>([]);
  const [visibleData, setVisibleData] = useState<SortedRow[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  // Refs for tracking requests
  const inFlightRequests = useRef<Set<string>>(new Set());

  // Update rows when data changes
  useEffect(() => {
    // This effect processes new data from the stream
    // We keep track of the latest data for each pool, regardless of block height
    // When a new block is found, we don't clear the table
    // Instead, we keep showing the existing data until we receive new data for each pool at the new height
    // This ensures a smooth transition between blocks
    
    if (paused) return;
    
    // Process each new data item to update caches. Templates are the same objects across updates while a pool's
    // template is unchanged (RealtimeTable), and processing one again changes nothing: skip those, and keep the
    // rows as they are when no template is new.
    let changed = false;
    // Extra connection rows (#321) are shown only while they're in the input: drop the ones that left.
    const extraKeys = new Set(stratumV1Data.filter(d => d.connection).map(realtimeRowKey));
    for (const k of latestPoolDataRef.current.keys()) {
      if (k.includes('\0') && !extraKeys.has(k)) {
        // Forgotten as processed too, so the same row is folded in again if it comes back (a pool shown again)
        const gone = latestPoolDataRef.current.get(k);
        if (gone) processedTemplates.current.delete(gone);
        latestPoolDataRef.current.delete(k);
        poolCoinbaseMap.current.delete(k);
        mergeMiningByPool.current.delete(k);
        changed = true;
      }
    }
    stratumV1Data.forEach(data => {
      if (processedTemplates.current.has(data)) return;
      processedTemplates.current.add(data);
      changed = true;
      // Reconstruct the coinbaseRaw so we know its unique string
      const newCoinbaseRaw = formatCoinbaseRaw(
        data.coinbase1,
        data.extranonce1,
        data.extranonce2_length,
        data.coinbase2
      );
  
      // Check if this row (pool, or pool + connection) had a coinbaseRaw stored:
      const rowKey = realtimeRowKey(data);
      const oldCoinbaseRaw = poolCoinbaseMap.current.get(rowKey);
      if (oldCoinbaseRaw && oldCoinbaseRaw !== newCoinbaseRaw) {
        // Remove the old coinbase from caches
        clearCoinbaseFromCaches(oldCoinbaseRaw);
      }
  
      // Store the new coinbaseRaw for this pool
      poolCoinbaseMap.current.set(rowKey, newCoinbaseRaw);

      const mmPrev = mergeMiningByPool.current.get(rowKey);
      if (!mmPrev || mmPrev.raw !== newCoinbaseRaw) {
        mergeMiningByPool.current.set(
          rowKey,
          nextMergeMiningState(mmPrev, newCoinbaseRaw, mergeMiningSummaryOf(data))
        );
      }
      
      // Store this data as the latest for this pool
      // If this is data for the current height, update the pool's data
      // If this is data for a new height (higher than current), update the current height
      if (data.connection) {
        // Another connection's row: never moves the table's height (its pool's row does)
        latestPoolDataRef.current.set(rowKey, data);
      } else if (currentHeightRef.current === null || data.height >= currentHeightRef.current) {
        if (data.height > (currentHeightRef.current || 0)) {
          // New block height detected, update the current height
          currentHeightRef.current = data.height;
        }
        
        // Always store the latest data for this pool at its height
        latestPoolDataRef.current.set(rowKey, data);
      }
    });

    // Update rows state with all the latest data from each pool
    if (changed) setRows(Array.from(latestPoolDataRef.current.values()));
  }, [stratumV1Data, paused]);

  // Compute derived fields without fee rate
  const computedRowsBase: Omit<SortedRow, 'feeRateComputed'>[] = useMemo(() => {
    return rows.map((row) => {
      // A pool's row only changes when its template (an immutable buffered object), the latency mode or its
      // merge-mining state does: reuse the previous row object otherwise, so memoized rows skip re-rendering and the
      // coinbase isn't decoded again on every update (perf harness, #157).
      const mmState = mergeMiningByPool.current.get(realtimeRowKey(row));
      const cached = baseRowCache.current.get(row);
      if (cached && cached.latencyAdjusted === latencyAdjusted && cached.mm === mmState) return cached.row;
      const built = buildBaseRow(row);
      baseRowCache.current.set(row, { latencyAdjusted, mm: mmState, row: built });
      return built;
    });

    function buildBaseRow(row: StratumV1Data): Omit<SortedRow, 'feeRateComputed'> {
      // Effective timestamp drives display/sorting; raw + latency ride along
      const timingFields = {
        timestamp: effectiveTimestamp(row, latencyAdjusted),
        raw_timestamp: row.timestamp,
        received_timestamp: row.received_timestamp,
        source_id: row.source_id,
        site: row.site,
        replica: row.replica,
        lat_ms: row.lat_ms,
        lat_m: row.lat_m,
      };
      try {
        const coinbaseRaw = formatCoinbaseRaw(
          row.coinbase1,
          row.extranonce1,
          row.extranonce2_length,
          row.coinbase2
        );
        reportParseFailure(coinbaseRaw, row.pool_name, row.height);
        const coinbase_outputs = computeCoinbaseOutputs(coinbaseRaw);
        const coinbaseScriptASCII = getFormattedCoinbaseAsciiTag(
          row.coinbase1,
          row.extranonce1,
          row.extranonce2_length,
          row.coinbase2
        );
        const coinbaseOutputValue = computeCoinbaseOutputValue(coinbaseRaw);
        const computedFirstTx = computeFirstTransaction(row.merkle_branches);
        const mm = mergeMiningByPool.current.get(realtimeRowKey(row));

        return {
          ...row,
          ...timingFields,
          ...mergeMiningFields(mm && mm.raw === coinbaseRaw ? mm : undefined),
          coinbaseRaw,
          coinbaseScriptASCII,
          coinbaseOutputValue,
          first_transaction: computedFirstTx,
          coinbase_outputs,
        };
      } catch (err) {
        console.error(
          `[useTableData] Error processing row for pool="${row.pool_name}" height=${row.height}:`,
          err
        );
        return {
          ...row,
          ...timingFields,
          coinbaseRaw: '',
          coinbaseScriptASCII: '',
          coinbaseOutputValue: 0,
          first_transaction: 'error',
          coinbase_outputs: [],
        };
      }
    }
  }, [rows, latencyAdjusted]);

  // Add fee rates to computed rows
  const computedRows: SortedRow[] = useMemo(() => {
    return computedRowsBase.map(row => {
      const fee = feeRateMap[row.first_transaction] ?? row.fee_rate;
      const cached = feeRowCache.current.get(row);
      if (cached && cached.fee === fee) return cached.row;
      const withFee = { ...row, feeRateComputed: fee } as SortedRow;
      feeRowCache.current.set(row, { fee, row: withFee });
      return withFee;
    });
  }, [computedRowsBase, feeRateMap]);

  // Cache or fetch missing fee rates, but never re-fetch the same txid. All new txids of one update go out
  // together: fetchFeeRates batches them into one request (lib/txFeeRates.ts, #198).
  useEffect(() => {
    if (paused) return;

    const missing = new Set<string>();
    computedRows.forEach((row) => {
      const txid = row.first_transaction;
      if (!txid || txid === EMPTY_TEMPLATE) return;
      if (feeRateMap[txid] !== undefined || isRequestInFlight(txid)) return;
      missing.add(txid);
    });
    if (missing.size === 0) return;

    const txids = [...missing];
    txids.forEach(markRequestInFlight);
    fetchFeeRates(txids)
      .then((rates) => {
        setFeeRateMap((prev) => {
          let next: typeof prev | null = null;
          for (const [txid, rate] of rates) {
            // Only fill in rates we don't already have
            if (prev[txid] !== undefined) continue;
            next ??= { ...prev };
            next[txid] = rate;
          }
          return next ?? prev;
        });
      })
      .catch((error) => {
        console.error(`Error fetching fee rates for ${txids.length} transactions:`, error);
      })
      .finally(() => {
        txids.forEach(clearRequestInFlight);
      });
  }, [computedRows, paused]);

  // Modified effect to fetch data for a specific block height.
  // Fetch only — row-building happens in the derive effect below, so
  // toggling latency adjustment never refetches or shows the spinner.
  useEffect(() => {
    // Clear the table immediately when filterBlockHeight changes
    setFilteredData([]);
    setHistoricalRawItems([]);
    setLoadError(null);

    // Reset the fetch in progress flag when filterBlockHeight changes
    fetchInProgress.current = false;

    // Special case for the being-mined block (height -1)
    if (filterBlockHeight === -1) {
      // Reset to realtime data for the being-mined block
      setIsFiltering(false);
      return;
    }

    // Regular case for historical blocks
    if (filterBlockHeight && filterBlockHeight > 0) {
      let cancelled = false;
      fetchInProgress.current = true;
      setIsFiltering(true);
      setIsLoading(true);

      // With the table's "Connections: All" setting, every connection's templates (#321): a pool's other connections
      // can carry work the first one doesn't. Otherwise one stream per pool, as before.
      fetch(`/api/mining-notify?height=${filterBlockHeight}${allConnections ? '&connections=all' : ''}`)
        .then(res => {
          const limited = rateLimitedMessage(res);
          if (limited && !cancelled) setLoadError(limited);
          return res.json();
        })
        .then(data => {
          if (cancelled) return;
          if (Array.isArray(data)) {
            setHistoricalRawItems(data);
          }
          setHistoricalFetchedHeight(filterBlockHeight);
          setIsLoading(false);
          fetchInProgress.current = false;
        })
        .catch(error => {
          if (cancelled) return;
          console.error("Error fetching historical data:", error);
          setHistoricalFetchedHeight(filterBlockHeight);
          setIsLoading(false);
          fetchInProgress.current = false;
        });
      return () => { cancelled = true; };
    } else {
      // Reset to realtime data if no filterBlockHeight
      setIsFiltering(false);
    }
  }, [filterBlockHeight, allConnections]);

  // Derive SortedRows from the fetched historical records. Re-runs when the
  // records arrive or the latency-adjusted toggle flips — no network involved.
  useEffect(() => {
    if (!isFiltering) return;

    // Process all items from the API response
    const processedData = historicalRawItems.map(item => {
      // Effective timestamp drives display/sorting; raw + latency ride along
      const timingFields = {
        timestamp: effectiveTimestamp(item, latencyAdjusted),
        raw_timestamp: item.timestamp,
        received_timestamp: item.received_timestamp,
        source_id: item.source_id,
        site: item.site,
        replica: item.replica,
        lat_ms: item.lat_ms,
        lat_m: item.lat_m,
        conns: item.conns,
        vpn: item.vpn,
      };
      try {
        const firstTx = computeFirstTransaction(item.merkle_branches);
        const coinbaseRaw = formatCoinbaseRaw(
          item.coinbase1,
          item.extranonce1,
          item.extranonce2_length,
          item.coinbase2
        );
        reportParseFailure(coinbaseRaw, item.pool_name, item.height);
        const coinbaseScriptASCII = getFormattedCoinbaseAsciiTag(
          item.coinbase1,
          item.extranonce1,
          item.extranonce2_length,
          item.coinbase2
        );
        const coinbaseOutputValue = computeCoinbaseOutputValue(coinbaseRaw);

        return {
          ...item,
          ...timingFields,
          first_transaction: firstTx,
          coinbaseRaw,
          coinbaseScriptASCII,
          coinbaseOutputValue,
          feeRateComputed: firstTx && firstTx !== EMPTY_TEMPLATE
            ? feeRateMapRef.current[firstTx] ?? "fetching..."
            : "N/A",
          coinbase_outputs: computeCoinbaseOutputs(coinbaseRaw),
        };
      } catch (err) {
        console.error(
          `[useTableData] Error processing historical row for pool="${item.pool_name}" height=${item.height}:`,
          err
        );
        return {
          ...item,
          ...timingFields,
          first_transaction: 'error',
          coinbaseRaw: '',
          coinbaseScriptASCII: '',
          coinbaseOutputValue: 0,
          feeRateComputed: 'N/A' as string | number,
          coinbase_outputs: [],
        };
      }
    });

    // Sort the data by timestamp ascending (oldest first)
    const sortedData = [...processedData].sort((a, b) => {
      return a.timestamp.localeCompare(b.timestamp);
    });

    // Merge-mining changes, per pool and connection, in time order: the rows come from all of a pool's connections
    // (#321), each shown at the copy that arrived first, so a change is against that connection's previous row, not
    // another connection's
    const mmStates = new Map<string, MergeMiningState>();
    for (const item of sortedData) {
      const key = `${item.pool_name}|${item.source_id ?? ''}`;
      const state = nextMergeMiningState(mmStates.get(key), item.coinbaseRaw, mergeMiningSummaryOf(item));
      mmStates.set(key, state);
      Object.assign(item, mergeMiningFields(state));
    }

    // Store the processed data for pagination
    setAllData(sortedData);
    setVisibleData(sortedData.slice(0, ITEMS_PER_PAGE));
    setHasMore(sortedData.length > ITEMS_PER_PAGE);
    setPage(1);

    // Also update filteredData for compatibility with existing code
    setFilteredData(sortedData);
    if (filterBlockHeight && filterBlockHeight > 0 && historicalFetchedHeight === filterBlockHeight) {
      setHistoricalSettledHeight(filterBlockHeight);
    }

    // Trigger fee rate fetching for all transactions in the historical data
    // by updating the feeRateMap with "fetching..." for each transaction
    setFeeRateMap(prev => {
      const newFeeRateMap = { ...prev };
      let hasNewTxids = false;

      sortedData.forEach(item => {
        const firstTx = item.first_transaction;
        if (firstTx && firstTx !== EMPTY_TEMPLATE && firstTx !== "N/A" && newFeeRateMap[firstTx] === undefined) {
          newFeeRateMap[firstTx] = "fetching...";
          hasNewTxids = true;
        }
      });

      // Only update the feeRateMap if we have new transactions
      return hasNewTxids ? newFeeRateMap : prev;
    });
  }, [historicalRawItems, latencyAdjusted, isFiltering, filterBlockHeight, historicalFetchedHeight]);

  // Separate effect to fetch fee rates for filtered data: one batched lookup per run for every txid still missing
  useEffect(() => {
    if (!isFiltering || filteredData.length === 0) return;

    // Each txid's earliest template time: our API searches the mempool as of then (lib/txFeeRates.ts)
    const missing = new Map<string, number | undefined>();
    filteredData.forEach(item => {
      const firstTx = item.first_transaction;
      if (!firstTx || firstTx === EMPTY_TEMPLATE || firstTx === "N/A") return;
      if (feeRateMap[firstTx] !== undefined && feeRateMap[firstTx] !== "fetching...") return;
      if (isRequestInFlight(firstTx)) return;
      const at = templateTimeMs(item.raw_timestamp ?? item.timestamp);
      const prev = missing.get(firstTx);
      missing.set(firstTx, prev === undefined || (at !== undefined && at < prev) ? at : prev);
    });
    if (missing.size === 0) return;

    const txids = [...missing.keys()];
    txids.forEach(markRequestInFlight);
    const apply = (rateOf: (txid: string) => number | string | undefined) => {
      const update = (prevData: SortedRow[]) => {
        let changed = false;
        const next = prevData.map(item => {
          const rate = rateOf(item.first_transaction);
          if (rate === undefined || item.feeRateComputed === rate) return item;
          changed = true;
          return { ...item, feeRateComputed: rate };
        });
        return changed ? next : prevData;
      };
      setFeeRateMap(prev => {
        const next = { ...prev };
        for (const txid of txids) {
          const rate = rateOf(txid);
          if (rate !== undefined) next[txid] = rate;
        }
        return next;
      });
      // Also update the filtered, visible and full data with the new fee rates
      setFilteredData(update);
      setVisibleData(update);
      setAllData(update);
    };
    fetchFeeRates(txids, txid => missing.get(txid))
      .then(rates => apply(txid => rates.get(txid)))
      .catch((error) => {
        console.error(`Error fetching fee rates for ${txids.length} transactions of the filtered data:`, error);
        apply(txid => (missing.has(txid) ? "Error" : undefined));
      })
      .finally(() => {
        txids.forEach(clearRequestInFlight);
      });
  }, [isFiltering, filteredData, feeRateMap]);

  // Update filtered data when data changes
  useEffect(() => {
    if (isFiltering) return; // Skip if we're in filtering mode
    
    if (isFirstFilteredDataRun.current) {
      // On first run, always set the data
      setFilteredData(computedRows);
      isFirstFilteredDataRun.current = false;
    } else {
      // On subsequent runs, only update if the data has actually changed
      // Compare only the essential properties to avoid deep comparison issues
      const hasChanged = computedRows.some((row, index) => {
        if (index >= filteredData.length) return true;
        const oldRow = filteredData[index];
        return (
          row.pool_name !== oldRow.pool_name ||
          row.height !== oldRow.height ||
          row.coinbaseScriptASCII !== oldRow.coinbaseScriptASCII ||
          row.first_transaction !== oldRow.first_transaction
        );
      }) || computedRows.length !== filteredData.length;
      
      if (hasChanged) {
        setFilteredData(computedRows);
      }
    }
  }, [computedRows, isFiltering, filteredData.length]);

  // Add separate effect to update filtered data when fee rates change
  useEffect(() => {
    if (!isFiltering || filteredData.length === 0) return;
    
    // Check if any fee rates have changed for our transactions
    let hasChanges = false;
    
    // Create a new array only if changes are needed
    const updatedData = filteredData.map(item => {
      if (
        item.first_transaction && 
        item.first_transaction !== EMPTY_TEMPLATE && 
        item.feeRateComputed !== feeRateMap[item.first_transaction] &&
        feeRateMap[item.first_transaction] !== undefined
      ) {
        hasChanges = true;
        return {
          ...item,
          feeRateComputed: feeRateMap[item.first_transaction]
        };
      }
      return item;
    });
    
    // Only update state if changes were made
    if (hasChanges) {
      setFilteredData(updatedData);
    }
  }, [feeRateMap, isFiltering]);

  // Function to load more data for infinite scrolling
  const loadMore = useCallback(() => {
    if (hasMore && !isLoading) {
      const nextPage = page + 1;
      
      // Load the next page of data from allData
      // Note: allData is not sorted here, the sorting will be done in the RealtimeTable component
      const newVisibleData = allData.slice(0, nextPage * ITEMS_PER_PAGE);
      
      // Update the visible data
      setVisibleData(newVisibleData);
      setPage(nextPage);
      setHasMore(allData.length > nextPage * ITEMS_PER_PAGE);
    }
  }, [hasMore, isLoading, page, allData, ITEMS_PER_PAGE, setVisibleData, setPage, setHasMore]);

  // Function to handle sorting
  const handleSort = useCallback((key: keyof SortedRow, sortConfig?: SortConfig) => {
    if (isFiltering && allData.length > 0) {
      // Sort the entire dataset for historical blocks
      
      // Use the direction from the provided sortConfig
      // This ensures consistency between the UI and the actual sorting
      const direction = sortConfig ? sortConfig.direction : "desc" as SortDirection;
      
      // Sort the entire dataset using our shared utility function
      const sortedAllData = sortRowsByKey(allData, key, direction);
      
      // Reset pagination to show the first page
      setPage(1);
      
      // Update the data with the sorted dataset
      setAllData(sortedAllData);
      setVisibleData(sortedAllData.slice(0, ITEMS_PER_PAGE));
      setHasMore(sortedAllData.length > ITEMS_PER_PAGE);
      
      // Also update filteredData for compatibility with existing code
      // This is important because rows is set to filteredData when isFiltering is true
      setFilteredData(sortedAllData);
    }
    
    // For realtime data, we don't need to do anything here
    // The RealtimeTable component will handle the sorting
  }, [isFiltering, allData, ITEMS_PER_PAGE, setAllData, setVisibleData, setPage, setHasMore, setFilteredData]);

  return {
    rows: isFiltering ? filteredData : computedRows,
    visibleRows: isFiltering ? visibleData : computedRows,
    isLoading,
    historicalSettled: !filterBlockHeight || filterBlockHeight <= 0 || historicalSettledHeight === filterBlockHeight,
    loadError,
    isFiltering,
    feeRateMap,
    loadMore,
    hasMore,
    handleSort,
    filteredData
  };
} 
