import React, { useRef, useEffect } from 'react';
import { SortedRow } from '@/types/tableTypes';
import { useLatencyAdjusted } from "./TimingDisplayContext";
import type { TimingVisualKey } from "./TimingDisplayContext";
import { useStreamStatus } from "@/lib/DataStreamContext";
import { InfoTip } from "@/components/TouchTooltip";

interface RealtimeTableSettingsProps {
  showSettings: boolean;
  onShowSettingsChange: (showSettings: boolean) => void;
  columnsVisible: { [key: string]: boolean };
  toggleColumn: (colKey: string) => void;
  latencySettingKey?: TimingVisualKey;
  /** Offer "Connections: All" (#321): the realtime table only. */
  connectionsSetting?: boolean;
}

export default function RealtimeTableSettings({
  showSettings,
  onShowSettingsChange,
  columnsVisible,
  toggleColumn,
  latencySettingKey = "table",
  connectionsSetting = false,
}: RealtimeTableSettingsProps) {
  const { allConnections, setAllConnections } = useStreamStatus();
  const settingsRef = useRef<HTMLDivElement>(null);
  const [latencyAdjusted, setLatencyAdjusted] = useLatencyAdjusted(latencySettingKey);

  // Column settings to be toggled in the UI
  const mainColumns: { key: keyof SortedRow; label: string }[] = [
    { key: "pool_name", label: "Pool Name" },
    { key: "height", label: "Height" },
    { key: "prev_hash", label: "Prev Block Hash" },
    { key: "coinbaseScriptASCII", label: "Coinbase Script (ASCII)" },
    { key: "clean_jobs", label: "Clean Jobs" },
    { key: "first_transaction", label: "First Tx" },
    { key: "fee_rate", label: "Fee Rate" },
    { key: "conns", label: "Conns (block heights)" },
    { key: "version", label: "Version" },
    { key: "nbits", label: "Nbits" },
    { key: "coinbaseRaw", label: "Coinbase RAW" },
    { key: "timestamp", label: "Time Received" },
    { key: "ntime", label: "Ntime" },
    { key: "coinbase_outputs", label: "Coinbase Outputs" },
    { key: "coinbaseOutputValue", label: "Coinbase Output Value" },
    { key: "mergeMining", label: "Merge Mining" },
    { key: "mergeMiningChange", label: "Merge Mining Change" },
  ];

  // Auto-hide settings panel if clicked outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(event.target as Node)) {
        // Notify parent component of settings change
        onShowSettingsChange(false);
      }
    };
    if (showSettings) {
      document.addEventListener("mousedown", handleClickOutside);
    } else {
      document.removeEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showSettings, onShowSettingsChange]);

  if (!showSettings) return null;

  const toggleBtnClass = (active: boolean) =>
    `w-12 shrink-0 border py-0.5 text-center text-sw-label font-medium transition-colors cursor-pointer ${
      active
        ? 'border-sw-info bg-sw-info-bg text-sw-info'
        : 'border-sw-line-2 bg-sw-raise text-sw-muted hover:text-sw-text'
    }`;

  return (
    <div
      ref={settingsRef}
      className="settings-dropdown fixed bg-sw-card text-sw-text border border-sw-line-2 shadow-[var(--sw-shadow)] p-2 z-50 min-w-[236px] font-ui"
      style={{
        top: '60px', // Position below the header
        right: '20px', // Position from the right edge
      }}
    >
      <div className="space-y-1 pb-2 mb-2 border-b border-sw-line-2">
        <div className="flex items-center justify-between gap-4 px-2 py-1">
          <InfoTip
            className="text-sw-meta font-medium text-sw-text"
            text="Subtract each pool's measured network latency (RTT/2) from Time Received"
          >
            Latency adjusted
          </InfoTip>
          <button
            type="button"
            aria-label="Latency adjusted"
            aria-pressed={latencyAdjusted}
            onClick={() => setLatencyAdjusted(!latencyAdjusted)}
            className={toggleBtnClass(latencyAdjusted)}
          >
            {latencyAdjusted ? "On" : "Off"}
          </button>
        </div>
        {connectionsSetting && (
          <div className="flex items-center justify-between gap-4 px-2 py-1">
            <InfoTip
              className="text-sw-meta font-medium text-sw-text"
              text="All: live, a row below a pool's row for each of its other connections while that connection's latest work matches no other connection's (only the cells that differ); at a block height, every connection's templates, with the connections that received each (Conns)"
            >
              Connections
            </InfoTip>
            <button
              type="button"
              aria-label="Connections"
              aria-pressed={allConnections}
              onClick={() => setAllConnections(!allConnections)}
              className={toggleBtnClass(allConnections)}
            >
              {allConnections ? "All" : "One"}
            </button>
          </div>
        )}
      </div>
      <div className="px-2 pb-1 text-sw-label font-semibold uppercase tracking-wide text-sw-muted">
        Toggle Columns
      </div>
      <div className="space-y-0.5">
        {mainColumns.map((col) => (
          <label
            key={col.key}
            className="flex items-center gap-2 px-2 py-0.5 text-sw-meta text-sw-text-2 hover:bg-sw-raise hover:text-sw-text cursor-pointer select-none"
          >
            <input
              type="checkbox"
              className="accent-[var(--sw-info)]"
              checked={columnsVisible[col.key]}
              onChange={() => toggleColumn(col.key.toString())}
            />
            <span>{col.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
