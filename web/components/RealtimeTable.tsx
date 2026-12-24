"use client";

import { sortedRowToStratum } from "@/utils/sortedRowToStratum";
import React, { useEffect, useMemo, useCallback } from "react";
import { useRouter } from "next/navigation";
import { Table, TableBody } from "@/components/ui/table";
import { StratumV1Data } from "@/lib/types";
import { useConnectionRows, useStreamStatus, useTemplateBuffer } from "@/lib/DataStreamContext";
import { compareLetters, type ConnectionRow } from "@/lib/connectionRows";
import { visibleDivergence, type DivergenceConnection } from "@/lib/streamDivergence";
import { latestPerPool } from "@/lib/templateBuffer";
import { useHistoricalData } from "@/lib/HistoricalDataContext";
import { useSelectedTemplate } from "@/lib/SelectedTemplateContext";
import { usePoolFilter } from "@/components/PoolFilterContext";
import { SortedRow, RealtimeTableProps, SortDirection } from "@/types/tableTypes";
import { useColumnVisibility, useColumnResizing, useSorting, usePagination } from "@/hooks/useTableState";
import { useTableData } from "@/hooks/useTableData";
import RealtimeTableHeader from "./RealtimeTableHeader";
import RealtimeTableRowComponent from "./RealtimeTableRow";
import { usePoolAddresses } from "@/lib/usePoolAddresses";
import RealtimeTableSettings from "./RealtimeTableSettings";
import { tableLatencySettingKey } from "@/utils/latencySettingKey";

export default function RealtimeTable({ 
  paused = false, 
  showSettings = false,
  onShowSettingsChange,
  filterBlockHeight,
  latencySettingKey
}: RealtimeTableProps) {
  const router = useRouter();
  const poolAddresses = usePoolAddresses();
  const effectiveLatencySettingKey = latencySettingKey ?? tableLatencySettingKey(filterBlockHeight);
  
  // Pools that recently sent templates faster than the live display shows them (#105); expired by the stream hook.
  // Read from the status context, which doesn't change on every stream flush.
  const { burstsByPool, allConnections, setAllConnections } = useStreamStatus();
  const handleExpandConnections = useCallback(() => setAllConnections(true), [setAllConnections]);

  // Shared template buffer: pre-filled from history, then fed by the stream; survives switching views (#130)
  const { entries: bufferedTemplates } = useTemplateBuffer();
  
  // Get historical data context
  const { 
    setHistoricalData, 
    setIsHistoricalDataLoaded, 
    setCurrentHistoricalHeight,
    currentHistoricalHeight,
    clearHistoricalData
  } = useHistoricalData();
  
  // Get selected template context
  const { setSelectedTemplate } = useSelectedTemplate();
  
  // Pool visibility filter
  const { isPoolVisible, allPools, hiddenPools } = usePoolFilter();
  
  // The latest template per pool, respecting pool visibility. useTableData keeps the rows at the current height.
  // The buffered template objects themselves (the same object per template across buffer updates), so only pools
  // with a new template get a new row.
  // Plus, realtime only, an extra row for each other connection whose latest work matches no other connection's
  // (#321, ?connections=all). Its template object is kept per row, so the row caches below work as for pools.
  const connectionRows = useConnectionRows();
  const [extraData] = React.useState(() => new WeakMap<ConnectionRow, StratumV1Data>());
  const stratumV1Data = useMemo(() => {
    const main = latestPerPool(bufferedTemplates, { isPoolVisible }).map((entry) => entry.data);
    if (filterBlockHeight && filterBlockHeight > 0) return main;
    const extra: StratumV1Data[] = [];
    for (const [pool, list] of connectionRows.byPool) {
      if (!isPoolVisible(pool)) continue;
      for (const r of list) {
        let d = extraData.get(r);
        if (!d) extraData.set(r, (d = { ...r.data, connection: r.connection }));
        extra.push(d);
      }
    }
    return extra.length ? [...main, ...extra] : main;
  }, [bufferedTemplates, isPoolVisible, connectionRows, filterBlockHeight, extraData]);
  
  // Use hooks for table state management
  const { columnsVisible, toggleColumn } = useColumnVisibility();
  const { columnWidths, handleMouseDown, resizeActiveRef } = useColumnResizing();
  
  // Get table data
  const { 
    rows,
    visibleRows,
    isLoading,
    loadError,
    isFiltering,
    hasMore,
    loadMore,
    handleSort: tableDataHandleSort,
    filteredData
  } = useTableData(stratumV1Data, paused, filterBlockHeight, effectiveLatencySettingKey);
  
  // Update historical data context when filtered data changes
  useEffect(() => {
    // Only update when viewing a historical block
    if (filterBlockHeight && filterBlockHeight > 0) {
      if (filteredData && filteredData.length > 0) {
        // Map SortedRow[] back to StratumV1Data[] for the context
        const historicalStratumData: StratumV1Data[] = filteredData.map(sortedRowToStratum);
        
        // Store the mapped data in the historical data context
        setHistoricalData(historicalStratumData);
        setIsHistoricalDataLoaded(true);
        setCurrentHistoricalHeight(filterBlockHeight);
        
        // Make sure the first record has a valid timestamp
        if (historicalStratumData[0]?.timestamp) {
          // Valid timestamp exists
        }
      }
    } else {
      // If not viewing a historical block, clear the historical data
      if (currentHistoricalHeight !== null) {
        clearHistoricalData();
      }
    }
  }, [filteredData, filterBlockHeight, setHistoricalData, setIsHistoricalDataLoaded, setCurrentHistoricalHeight, currentHistoricalHeight, clearHistoricalData, isLoading]);
  
  // Initialize sorting
  const { 
    sortConfig, 
    isSorting,
    setSortConfig,
    sortData
  } = useSorting(isFiltering);
  // The Conns column (#321) has data only for a block height's templates read with "Connections: All" (every
  // connection's, exact copies once): left out in the realtime view and with the setting off.
  const shownColumns = useMemo(
    () => (isFiltering && allConnections ? columnsVisible : { ...columnsVisible, conns: false }),
    [isFiltering, allConnections, columnsVisible],
  );
  
  // Initialize pagination
  const {
    loadMoreRef
  } = usePagination(isFiltering, isLoading, isSorting);
  
  // Handle sorting
  const handleSort = useCallback((key: keyof SortedRow) => {
    // Special case for timestamp column
    if (key === "timestamp") {
      // Toggle the sort direction based on the current sort configuration
      // If the current sort key is timestamp and direction is ascending, switch to descending
      // Otherwise, use ascending (this handles both the initial case and switching from desc to asc)
      const newDirection = 
        sortConfig?.key === "timestamp" && sortConfig.direction === "asc" 
          ? "desc" as SortDirection 
          : "asc" as SortDirection;
      
      const newSortConfig = { key: "timestamp" as keyof SortedRow, direction: newDirection };
      
      // First update the UI sort configuration
      setSortConfig(newSortConfig);
      
      // Then call the tableDataHandleSort with the SAME direction to ensure consistency
      tableDataHandleSort("timestamp" as keyof SortedRow, newSortConfig);
      return;
    }
    
    // For other columns, determine the new sort direction
    const newDirection = 
      sortConfig?.key === key && sortConfig.direction === "asc" 
        ? "desc" as SortDirection 
        : "asc" as SortDirection;
    
    // Update the sort configuration
    const newSortConfig = { key, direction: newDirection };
    setSortConfig(newSortConfig);
    
    // Call the tableDataHandleSort with the SAME direction to ensure consistency
    tableDataHandleSort(key, newSortConfig);
  }, [sortConfig, setSortConfig, tableDataHandleSort]);
  
  // Get the rows to display based on filtering and sorting, then apply pool visibility
  // Another connection's row (#321) follows its pool's row under any sort, in letter order, and only while it is at
  // least at the pool row's height (an older one is about to be replaced or removed).
  const displayedRows = useMemo(() => {
    const base = (isFiltering
      ? visibleRows
      : sortData(rows)).filter(row => isPoolVisible(row.pool_name));
    if (isFiltering || !base.some(r => r.connection)) return base;
    const subs = new Map<string, SortedRow[]>();
    for (const r of base) {
      if (!r.connection) continue;
      let list = subs.get(r.pool_name);
      if (!list) subs.set(r.pool_name, (list = []));
      list.push(r);
    }
    const out: SortedRow[] = [];
    for (const r of base) {
      if (r.connection) continue;
      out.push(r);
      const list = subs.get(r.pool_name)?.filter(s => s.height >= r.height);
      if (list?.length) out.push(...list.sort((a, b) => compareLetters(a.connection!, b.connection!)));
    }
    return out;
  }, [isFiltering, visibleRows, rows, sortData, isPoolVisible]);
  // Each extra row's pool row, for showing only the cells that differ.
  const baseRows = useMemo(() => {
    const out = new Map<string, SortedRow>();
    for (const r of displayedRows) if (!r.connection) out.set(r.pool_name, r);
    return out;
  }, [displayedRows]);
  // The letter on a pool's own row, shown only while it has another connection's row below it.
  const poolLetters = useMemo(() => {
    const out = new Map<string, string>();
    for (let i = 0; i + 1 < displayedRows.length; i++) {
      const r = displayedRows[i];
      if (r.connection || !displayedRows[i + 1].connection) continue;
      const l = connectionRows.letterOf(r.pool_name, r.site, r.replica);
      if (l) out.set(r.pool_name, l);
    }
    return out;
  }, [displayedRows, connectionRows]);
  // Lightweight divergence marker entries in "Connections: One" mode (#356): only at or above the row's height.
  const poolDivergence = useMemo(() => {
    const out = new Map<string, DivergenceConnection[]>();
    if (isFiltering || allConnections || connectionRows.divergenceByPool.size === 0) return out;
    for (const r of displayedRows) {
      if (r.connection) continue;
      const entries = visibleDivergence(connectionRows.divergenceByPool.get(r.pool_name), r.height);
      if (entries) out.set(r.pool_name, entries);
    }
    return out;
  }, [displayedRows, connectionRows, allConnections, isFiltering]);
  // Stable keys (a duplicate gets a suffix), so a re-sort moves rows instead of re-rendering them all. Realtime shows
  // one row per pool, keyed by pool: a pool's new template updates its row in place instead of unmounting it and
  // mounting a new one. A historical block lists many templates per pool, keyed by template.
  const rowKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return displayedRows.map((r) => {
      const k = isFiltering ? `${r.pool_name}|${r.height}|${r.ntime}|${r.raw_timestamp ?? r.timestamp}`
        : r.connection ? `${r.pool_name}\0${r.connection}` : r.pool_name;
      const n = seen.get(k) ?? 0;
      seen.set(k, n + 1);
      return n ? `${k}#${n}` : k;
    });
  }, [displayedRows, isFiltering]);
  

  // Handle template selection for BlockTemplateCard
  const handleTemplateSelect = useCallback((row: SortedRow) => {
    // If we're viewing realtime data (not filtering by block height), navigate to template page
    if (!isFiltering) {
      // Another connection's row: the template page shows the pool's own stream, so it has nowhere to go
      if (row.connection) return;
      // Navigate to the template page for realtime data
      router.push(`/template/${encodeURIComponent(row.pool_name)}`);
      return;
    }
    
    // For historical data, show in side panel
    const stratumData: StratumV1Data = {
      pool_name: row.pool_name,
      timestamp: row.raw_timestamp ?? row.timestamp,
      lat_ms: row.lat_ms,
      lat_m: row.lat_m,
      job_id: row.job_id,
      height: row.height,
      prev_hash: row.prev_hash,
      version: row.version,
      coinbase1: row.coinbase1,
      coinbase2: row.coinbase2,
      merkle_branches: row.merkle_branches,
      nbits: row.nbits || '',
      ntime: row.ntime || '',
      clean_jobs: row.clean_jobs,
      extranonce1: row.extranonce1,
      extranonce2_length: row.extranonce2_length,
      coinbase_outputs: row.coinbase_outputs
        .filter(output => output.address !== undefined)
        .map(output => ({
          address: output.address!,
          value: output.value,
        })),
      first_transaction: row.first_transaction,
      fee_rate: row.fee_rate,
      merkle_branch_colors: row.merkle_branch_colors
    };
    
    setSelectedTemplate(stratumData);
  }, [setSelectedTemplate, isFiltering, router]);

  // Set up the intersection observer for infinite scrolling
  useEffect(() => {
    if (isFiltering) {
      const options = {
        root: null,
        rootMargin: '20px',
        threshold: 0.1,
      };

      const observer = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting && hasMore && !isLoading && !isSorting) {
          loadMore();
        }
      }, options);

      const loadMoreElement = loadMoreRef.current;
      if (loadMoreElement) {
        observer.observe(loadMoreElement);
      }

      return () => {
        if (loadMoreElement) {
          observer.disconnect();
        }
      };
    }
  }, [isFiltering, hasMore, isLoading, loadMore, isSorting, loadMoreRef]);

  return (
    // No scroll anchoring in the table (#391): rows are keyed by pool and move when a new template re-sorts them, and
    // the browser would follow the row it anchored on, so the reader's scroll position jumped (to the top, as rows
    // moved up). With anchoring off, a live update never moves the page; rows change under a still viewport.
    <div className="relative overflow-hidden px-4 pb-4 min-h-[200px] [overflow-anchor:none]">
      {isLoading && (
        <div className="fixed inset-x-0 top-0 bottom-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 p-4 rounded-lg shadow-lg text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-orange-500 mx-auto mb-2"></div>
          </div>
        </div>
      )}

      {/* Column Settings Dropdown */}
      <RealtimeTableSettings 
        showSettings={showSettings}
        onShowSettingsChange={onShowSettingsChange || (() => {})}
        columnsVisible={columnsVisible}
        toggleColumn={toggleColumn}
        latencySettingKey={effectiveLatencySettingKey}
        connectionsSetting
      />

      {/* The Table */}
      <Table className="w-full table-fixed">
        <RealtimeTableHeader 
          columnsVisible={shownColumns}
          columnWidths={columnWidths}
          handleMouseDown={handleMouseDown}
          handleSort={handleSort}
          sortConfig={sortConfig}
          resizeActiveRef={resizeActiveRef}
        />

        <TableBody>
          {displayedRows.map((row, idx) => (
            <RealtimeTableRowComponent
              // Keyed by pool (realtime) or template (historical), not position: see rowKeys.
              key={rowKeys[idx]}
              row={row}
              burst={row.connection ? undefined : burstsByPool?.[row.pool_name]}
              connectionLetter={row.connection ?? (isFiltering ? undefined : poolLetters.get(row.pool_name))}
              divergence={row.connection ? undefined : poolDivergence.get(row.pool_name)}
              onExpandConnections={handleExpandConnections}
              base={row.connection ? baseRows.get(row.pool_name) : undefined}
              poolAddresses={poolAddresses}
              columnsVisible={shownColumns}
              columnWidths={columnWidths}
              handleTemplateSelect={handleTemplateSelect}
            />
          ))}
          
          {/* Add a loading indicator at the bottom for infinite scrolling */}
          {isFiltering && hasMore && (
            <tr>
              <td colSpan={Object.keys(shownColumns).filter(key => shownColumns[key as keyof typeof shownColumns]).length}>
                <div ref={loadMoreRef} className="flex justify-center p-4">
                  {isLoading ? (
                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-gray-900 dark:border-gray-100"></div>
                  ) : (
                    <div className="text-sm text-gray-500">Scroll for more</div>
                  )}
                </div>
              </td>
            </tr>
          )}
        </TableBody>
      </Table>
      
      {/* Show waiting message if no rows */}
      {displayedRows.length === 0 && !isLoading && (
        <div className="text-center text-black dark:text-white py-20 flex items-center justify-center min-h-[150px]">
          <div>
            {allPools.length > 0 && hiddenPools.size >= allPools.length ? (
              <>
                <div className="text-xl mb-2">All pools are filtered out</div>
                <div className="text-sm text-gray-500 dark:text-gray-400">Adjust the Pools filter to display data</div>
              </>
            ) : hiddenPools.size > 0 && !isFiltering ? (
              <>
                <div className="text-xl mb-2">No data from selected pools yet</div>
                <div className="text-sm text-gray-500 dark:text-gray-400">Waiting for messages or adjust the Pools filter</div>
              </>
            ) : isFiltering && loadError ? (
              <>
                <div className="text-xl mb-2">Templates not loaded</div>
                <div className="text-sm text-gray-500 dark:text-gray-400">{loadError}</div>
              </>
            ) : isFiltering ? (
              <>
                <div className="text-xl mb-2">No data found for this block</div>
                <div className="text-sm text-gray-500 dark:text-gray-400">Try selecting a different block</div>
              </>
            ) : (
              "Waiting for new stratum messages..."
            )}
          </div>
        </div>
      )}
    </div>
  );
}
