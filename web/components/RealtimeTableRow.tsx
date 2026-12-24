import React, { useRef } from 'react';
import { TableCell, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { SortedRow } from '@/types/tableTypes';
import { formatPrevBlockHash, formatTimeReceived, formatNtime } from '@/utils/formatters';
import { getMerkleColor, getTimeColor, generateColorFromOutputs } from '@/utils/colorUtils';
import { CoinbaseOutputDetail, EMPTY_TEMPLATE } from '@/utils/bitcoinUtils';
import { Zap } from 'lucide-react';
import type { PoolBurst } from '@/lib/useDataStream';
import { childTitle, feeRateChildOf } from '@/lib/txFeeRates';
import { outputsLabel, poolForAddress, poolLine, type PoolAddressMap } from '@/lib/poolAddresses';
import { describeDivergenceEntry, type DivergenceConnection } from '@/lib/streamDivergence';
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";

/**
 * Click decision for the `/table` `+N` divergence badge (#356, #349): desktop mouse click switches immediately to
 * "Connections: All", whereas a touch tap yields to `TooltipTrigger` so the divergence summary popover pins open
 * (with an explicit "Switch to Connections: All" button inside).
 */
export function handleDivergenceBadgeClick(
  isTouch: boolean,
  onExpandConnections?: () => void,
): "pin_tooltip" | "expand" {
  if (isTouch) return "pin_tooltip";
  onExpandConnections?.();
  return "expand";
}

function DivergenceBadge({
  divergence,
  onExpandConnections,
}: {
  divergence: DivergenceConnection[];
  onExpandConnections?: () => void;
}) {
  const touchRef = useRef(false);
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onPointerDown={(e) => {
              touchRef.current = e.pointerType === "touch" || e.pointerType === "pen";
            }}
            onClick={(e) => {
              e.stopPropagation();
              const isTouch = touchRef.current;
              touchRef.current = false;
              handleDivergenceBadgeClick(isTouch, onExpandConnections);
            }}
            className="ml-1 shrink-0 border border-sw-line-2 bg-sw-raise px-1 text-[10px] leading-[14px] font-medium text-sw-text-2 hover:border-sw-info hover:bg-sw-info-bg hover:text-sw-info transition-colors cursor-pointer"
            aria-label={`${divergence.length} other connection${divergence.length > 1 ? "s" : ""} on different work; tap for details or click to show all connections`}
            data-connection-divergence={divergence.length}
          >
            +{divergence.length}
          </button>
        </TooltipTrigger>
        <TooltipContent className="bg-sw-card text-sw-text border border-sw-line-2 shadow-[var(--sw-shadow)] p-2 max-w-xs font-ui">
          <div className="text-sw-label font-medium text-sw-text mb-1">
            {divergence.length === 1
              ? "1 other connection on different work"
              : `${divergence.length} other connections on different work`}
          </div>
          {divergence.map((entry) => (
            <div key={entry.connection} className="text-sw-label text-sw-text-2">
              {describeDivergenceEntry(entry)}
            </div>
          ))}
          <div className="mt-1 pt-1 border-t border-sw-line text-[10px] text-sw-muted">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onExpandConnections?.();
              }}
              className="text-sw-info hover:underline cursor-pointer"
            >
              Switch to Connections: All ›
            </button>
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

interface RealtimeTableRowProps {
  row: SortedRow;
  /** This pool recently sent templates faster than the live display shows them (#105). */
  burst?: PoolBurst;
  /**
   * The connection's letter (#321): on another connection's extra row (`row.connection`), and on a pool's own row while
   * one is below it.
   */
  connectionLetter?: string;
  /**
   * Other connections currently on distinct work in "Connections: One" mode (#356): drives the calm `+N` marker next
   * to the pool name, with differing merkle steps on hover and click to switch to "Connections: All".
   */
  divergence?: DivergenceConnection[];
  /** Called when the user clicks the `+N` divergence marker to inspect other connections' rows. */
  onExpandConnections?: () => void;
  /**
   * On another connection's extra row: its pool's row. Cells equal to the pool row's are left blank, so the row shows
   * only what this connection's work changes.
   */
  base?: SortedRow;
  /** Payout address → pool, for the Outputs cell's labels (#344); null until loaded. */
  poolAddresses?: PoolAddressMap | null;
  columnsVisible: { [key: string]: boolean };
  columnWidths: { [key: string]: number };
  handleTemplateSelect: (row: SortedRow) => void;
}

function RealtimeTableRowComponent({
  row,
  burst,
  connectionLetter,
  divergence,
  onExpandConnections,
  base,
  poolAddresses = null,
  columnsVisible,
  columnWidths,
  handleTemplateSelect
}: RealtimeTableRowProps) {
  const extra = row.connection !== undefined;
  // Extra rows show only cells that differ from the pool row (Time Received always: it's this connection's).
  const valueOf = (k: string) => JSON.stringify(k === 'fee_rate' ? row.feeRateComputed : (row as unknown as Record<string, unknown>)[k]);
  const baseOf = (k: string) => JSON.stringify(k === 'fee_rate' ? base?.feeRateComputed : (base as unknown as Record<string, unknown> | undefined)?.[k]);
  const show = (k: string) => !base || k === 'timestamp' || valueOf(k) !== baseOf(k);
  const blank = (k: string) => <TableCell style={{ width: columnWidths[k] }} className="p-1" />;
  const poolTip = extra
    ? `${row.pool_name}, connection ${row.connection}: its latest work matches no other connection's`
    : connectionLetter ? `${row.pool_name}, connection ${connectionLetter}` : undefined;
  return (
    <TableRow
      // relative z-0: each row is its own stacking context, so the browser repaints only the rows that changed instead
      // of the whole table on every update (no visual change).
      className={`relative z-0 hover:bg-[hsl(var(--muted))] ${extra ? "" : "cursor-pointer"}`}
      data-connection={row.connection}
      onClick={() => handleTemplateSelect(row)}
    >
      {columnsVisible.pool_name && (
        <TableCell
          style={{ width: columnWidths.pool_name }}
          className="p-1 truncate"
          {...tipAttrs(poolTip)}
        >
          <div className="flex items-center justify-between gap-1">
            <span className={`inline-flex min-w-0 items-center ${extra ? "pl-3 text-muted-foreground" : ""}`}>
              <span className="truncate">{row.pool_name}</span>
              {connectionLetter && (
                <span className="ml-1 shrink-0 rounded-sm bg-foreground/10 px-1 align-[1px] text-[10px] leading-[14px] text-foreground/75">
                  {connectionLetter}
                </span>
              )}
              {!extra && divergence && divergence.length > 0 && (
                <DivergenceBadge divergence={divergence} onExpandConnections={onExpandConnections} />
              )}
            </span>
            {burst && (
              <InfoTip
                underline={false}
                className="ml-1 shrink-0 text-amber-600 dark:text-amber-400"
                text={`Burst: this pool sent templates faster than the live display shows them. ${burst.suppressed.toLocaleString()} weren't shown live since ${new Date(burst.firstMs).toLocaleTimeString()}; all of them are stored.`}
              >
                <span aria-label="Burst of templates" data-burst={burst.suppressed}>
                  <Zap className="h-3 w-3" aria-hidden="true" />
                </span>
              </InfoTip>
            )}
          </div>
        </TableCell>
      )}
      
      {columnsVisible.height && (!show('height') ? blank('height') :
        <TableCell
          style={{ width: columnWidths.height }}
          className="p-1 truncate"
        >
          {row.height}
        </TableCell>
      )}
      
      {columnsVisible.prev_hash && (!show('prev_hash') ? blank('prev_hash') :
        <TableCell
          style={{ width: columnWidths.prev_hash }}
          className="p-1"
          {...tipAttrs(formatPrevBlockHash(row.prev_hash))}
        >
          <div className="w-full overflow-hidden text-ellipsis whitespace-nowrap" style={{ direction: 'rtl' }}>
            {formatPrevBlockHash(row.prev_hash)}
          </div>
        </TableCell>
      )}
      
      {columnsVisible.coinbaseScriptASCII && (!show('coinbaseScriptASCII') ? blank('coinbaseScriptASCII') :
        <TableCell
          style={{ width: columnWidths.coinbaseScriptASCII }}
          className="p-1 truncate"
          {...tipAttrs(row.coinbaseScriptASCII || undefined)}
        >
          {row.coinbaseScriptASCII}
        </TableCell>
      )}
      
      {columnsVisible.clean_jobs && (!show('clean_jobs') ? blank('clean_jobs') :
        <TableCell
          style={{ width: columnWidths.clean_jobs }}
          className="p-1 truncate"
        >
          {row.clean_jobs?.toString() || "N/A"}
        </TableCell>
      )}
      
      {columnsVisible.first_transaction && (!show('first_transaction') ? blank('first_transaction') :
        <TableCell
          style={{ width: columnWidths.first_transaction }}
          className="p-1 truncate"
        >
          {row.first_transaction === EMPTY_TEMPLATE ? (
            <InfoTip className="text-muted-foreground" text="No transactions besides the coinbase">
              {EMPTY_TEMPLATE}
            </InfoTip>
          ) : row.first_transaction ? (
            <span className="inline-flex max-w-full items-center gap-1">
              <a
                href={`https://mempool.space/tx/${row.first_transaction}`}
                target="_blank"
                rel="noopener noreferrer"
                className="truncate text-blue-700 dark:text-blue-400 underline"
                title={row.first_transaction}
                onClick={(e) => e.stopPropagation()}
              >
                {row.first_transaction}
              </a>
              <InfoTip iconOnly label="Full first transaction ID" text={row.first_transaction} className="shrink-0" />
            </span>
          ) : (
            "N/A"
          )}
        </TableCell>
      )}
      
      {columnsVisible.fee_rate && (!show('fee_rate') ? blank('fee_rate') :
        <TableCell
          style={{ width: columnWidths.fee_rate }}
          className="p-1 truncate"
        >
          {typeof row.feeRateComputed === "number"
            ? row.feeRateComputed
            : row.feeRateComputed || "N/A"}
          {typeof row.feeRateComputed === "number" && (() => {
            const child = feeRateChildOf(row.first_transaction);
            return child ? (
              <InfoTip className="ml-1 text-xs text-muted-foreground" text={childTitle(child)}>+child</InfoTip>
            ) : null;
          })()}
        </TableCell>
      )}
      
      {columnsVisible.conns && (
        <TableCell
          style={{ width: columnWidths.conns }}
          className="p-1 truncate"
          {...tipAttrs(row.conns?.length ? `received on connection${row.conns.length > 1 ? "s" : ""} ${row.conns.join(", ")} (first one first)${row.vpn ? "; only VPN connections received it: its time includes the tunnel and is never compared" : ""}` : undefined)}
        >
          {row.conns?.length ? (
            <>
              <span>{row.conns[0]}</span>
              {row.conns.length > 1 && <span className="text-foreground/40"> {row.conns.slice(1).join(" ")}</span>}
              {row.vpn && <span className="text-foreground/40"> VPN</span>}
            </>
          ) : null}
        </TableCell>
      )}

      {columnsVisible.version && (!show('version') ? blank('version') :
        <TableCell
          style={{ width: columnWidths.version }}
          className="p-1 truncate"
        >
          {row.version}
        </TableCell>
      )}

      {columnsVisible.nbits && (!show('nbits') ? blank('nbits') :
        <TableCell
          style={{ width: columnWidths.nbits }}
          className="p-1 truncate"
        >
          {row.nbits || "N/A"}
        </TableCell>
      )}
      
      {columnsVisible.coinbaseRaw && (!show('coinbaseRaw') ? blank('coinbaseRaw') :
        <TableCell
          style={{ width: columnWidths.coinbaseRaw }}
          className="p-1 truncate"
        >
          {row.coinbaseRaw}
        </TableCell>
      )}
      
      {columnsVisible.timestamp && (!show('timestamp') ? blank('timestamp') :
        <TableCell
          style={{ width: columnWidths.timestamp }}
          className="p-1 truncate"
          {...tipAttrs(formatTimeReceived(row.timestamp))}
        >
          {formatTimeReceived(row.timestamp)}
        </TableCell>
      )}
      
      {columnsVisible.ntime && (!show('ntime') ? blank('ntime') :
        <TableCell
          style={{ 
            width: columnWidths.ntime,
            backgroundColor: row.ntime ? getTimeColor(formatNtime(row.ntime)) : "transparent",
            border: row.ntime ? `1px solid ${getTimeColor(formatNtime(row.ntime))}` : "1px solid transparent"
          }}
          className="p-1 truncate text-black"
        >
          {row.ntime ? formatNtime(row.ntime) : "N/A"}
        </TableCell>
      )}
      
      {/* Merkle branch columns */}
      {Array.from({ length: 13 }).map((_, i) => {
        let bg = "transparent";
        if (row.merkle_branch_colors && row.merkle_branch_colors[i]) {
          bg = row.merkle_branch_colors[i];
        } else if (row.merkle_branches && row.merkle_branches[i]) {
          bg = getMerkleColor(row.merkle_branches[i]);
        }
        const branchValue = row.merkle_branches
          ? row.merkle_branches[i] || ""
          : "";
        if (base && branchValue === (base.merkle_branches?.[i] ?? "")) return <TableCell key={i} className="p-1" />;
        return (
          <TableCell
            key={i}
            className="p-1 truncate text-sm text-black"
            style={{ backgroundColor: bg, border: `1px solid ${bg}` }}
            {...tipAttrs(branchValue || undefined)}
          >
            {branchValue}
          </TableCell>
        );
      })}
      
      {columnsVisible.coinbase_outputs && (!show('coinbase_outputs') ? blank('coinbase_outputs') :
        <TableCell
          className="p-1 truncate text-black"
          style={{
            ...{
              width: columnWidths.coinbase_outputs,
            },
            backgroundColor: generateColorFromOutputs(
              (row.coinbase_outputs || []).filter((o): o is CoinbaseOutputDetail & { address: string } => !!o.address)
            ),
            border: `1px solid ${generateColorFromOutputs(
              (row.coinbase_outputs || []).filter((o): o is CoinbaseOutputDetail & { address: string } => !!o.address)
            )}`,
          }}
        >
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                {/* The pool each output pays (#344): its name when the pools list has the address, else the short address */}
                <span>{outputsLabel(row.coinbase_outputs, poolAddresses)}</span>
              </TooltipTrigger>
              <TooltipContent className="bg-background text-foreground border rounded-sm shadow-lg p-2 max-w-xs wrap-break-word">
                {row.coinbase_outputs && row.coinbase_outputs.length > 0 ? (
                  row.coinbase_outputs
                    .filter((o): o is CoinbaseOutputDetail & { address: string } => !!o.address)
                    .map((output, index) => {
                      const pool = poolForAddress(output.address, poolAddresses);
                      return (
                      <div key={index} className="text-xs mb-1">
                        {pool && <><span className="font-semibold">Pool:</span> {poolLine(pool)}<br /></>}
                        <span className="font-semibold">Address:</span> {output.address}
                        <br />
                        <span className="font-semibold">Value:</span> {(output.value / 100000000).toFixed(8)} BTC
                      </div>
                      );
                    })
                ) : (
                  <p>No coinbase outputs found.</p>
                )}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </TableCell>
      )}
      
      {columnsVisible.coinbaseOutputValue && (!show('coinbaseOutputValue') ? blank('coinbaseOutputValue') :
        <TableCell
          style={{ width: columnWidths.coinbaseOutputValue }}
          className="p-1 truncate"
        >
          {isNaN(row.coinbaseOutputValue)
            ? "N/A"
            : (row.coinbaseOutputValue / 100000000).toFixed(8)}
        </TableCell>
      )}

      {columnsVisible.mergeMining && (!show('mergeMining') ? blank('mergeMining') :
        <TableCell
          style={{ width: columnWidths.mergeMining }}
          className="p-1 truncate"
          {...tipAttrs(row.mergeMining || "No merge-mining commitments")}
        >
          {row.mergeMining || "–"}
        </TableCell>
      )}

      {columnsVisible.mergeMiningChange && (!show('mergeMiningChange') ? blank('mergeMiningChange') :
        <TableCell
          style={{ width: columnWidths.mergeMiningChange }}
          className={`p-1 truncate ${row.mergeMiningSetChanged ? "text-amber-600 dark:text-amber-400 font-semibold" : ""}`}
          {...tipAttrs(
            row.mergeMiningChange
              ? `${row.mergeMiningChange} (vs this pool's previous template${row.mergeMiningSetChanged ? "; the set of chains changed" : ""})`
              : "First template seen from this pool"
          )}
          data-mm-set-changed={row.mergeMiningSetChanged ? "true" : undefined}
        >
          {row.mergeMiningChange || ""}
        </TableCell>
      )}
    </TableRow>
  );
}

// Memoized: rows are reused objects while their pool's template is unchanged (useTableData), so a new template
// re-renders only its own row, not the whole table (perf harness, #157).
export default React.memo(RealtimeTableRowComponent);
