"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import { COLUMNS, type ColumnKey } from "./liveColumns";
import s from "./LiveTable.module.css";

// The template tables' Columns menu (Home's live table, #446; the Block page's template list, #459): the latency and
// connection settings, then one checkbox per column. Closes on a click outside or Escape; kept on screen on a phone.

export interface ColumnsMenuProps {
  latencyAdjusted: boolean;
  onLatencyAdjusted: (on: boolean) => void;
  allConnections: boolean;
  onAllConnections: (on: boolean) => void;
  /** What "Every connection" does on this table. */
  allConnectionsTitle: string;
  columns: Readonly<Record<ColumnKey, boolean>>;
  onToggleColumn: (k: ColumnKey) => void;
  /** Columns this table doesn't offer. */
  omit?: readonly ColumnKey[];
}

export default function ColumnsMenu({
  latencyAdjusted, onLatencyAdjusted, allConnections, onAllConnections, allConnectionsTitle, columns, onToggleColumn, omit = [],
}: ColumnsMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  // Keep the open menu on screen: it hangs left from its button, which on a phone sits at the left edge.
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const m = boxRef.current;
    if (!open || !m) return;
    const place = () => {
      m.style.transform = "";
      const r = m.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const dx = r.left < 8 ? 8 - r.left : r.right > vw - 8 ? vw - 8 - r.right : 0;
      if (dx) m.style.transform = `translateX(${dx}px)`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  return (
    <div className={s.menuWrap} ref={ref}>
      <button type="button" className={s.btn} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(o => !o)} title="Columns and settings">
        <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />Columns
      </button>
      {open && (
        <div className={s.menu} ref={boxRef} role="group" aria-label="Columns and settings">
          <label title="Subtract each pool's measured network latency (RTT/2) from the receive time">
            <input type="checkbox" checked={latencyAdjusted} onChange={() => onLatencyAdjusted(!latencyAdjusted)} />
            Latency adjusted
          </label>
          <label title={allConnectionsTitle}>
            <input type="checkbox" checked={allConnections} onChange={() => onAllConnections(!allConnections)} />
            Every connection
          </label>
          <hr />
          <h3>Columns</h3>
          {COLUMNS.filter(c => !omit.includes(c.key)).map(c => (
            <label key={c.key} title={c.title}>
              <input type="checkbox" checked={columns[c.key]} onChange={() => onToggleColumn(c.key)} />
              {c.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
