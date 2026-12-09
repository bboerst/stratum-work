"use client";

import React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { LayoutGrid, Search, X } from "lucide-react";
import type { VisualStatus } from "@/visuals/framework/types";
import { STATUS_HELP } from "@/visuals/framework/StatusBadge";
import { useVisualsMenu } from "../useVisualsMenu";

// The redesign's Visuals menu (#438): the same catalog, search and keys as the current view switcher
// (useVisualsMenu), drawn in the new style. A grid of entries, each with its icon as a small glyph; on a phone, a
// full-screen sheet under the top bar.

export function SwBadge({ status }: { status: VisualStatus }) {
  if (status === "stable") return null;
  const tone = status === "beta" ? "bg-sw-warn-bg text-sw-warn" : "bg-sw-info-bg text-sw-info";
  return (
    <span title={STATUS_HELP[status]} className={`rounded-chip px-1.5 text-[10.5px] font-semibold uppercase leading-[16px] tracking-[0.04em] ${tone}`}>
      {status}
    </span>
  );
}

const KBD = "rounded-chip border border-b-2 border-sw-line-2 px-[5px] py-px font-mono text-[11px] leading-none text-sw-muted";

export function RedesignVisualsMenu() {
  const {
    open, close, query, setQuery, active, setActive, top, current, groups,
    buttonRef, dialogRef, inputRef, listId, onKeyDown, onButtonClick,
  } = useVisualsMenu("[data-topbar]");
  let n = 0;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={onButtonClick}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Visuals (press /)"
        aria-label={`Visuals${current ? `, now on ${current.title}` : ""}`}
        className={`inline-flex shrink-0 items-center gap-2 border border-sw-line-2 px-3 py-[6px] text-sw-body text-sw-text transition-colors ${
          open ? "bg-sw-raise" : "hover:bg-sw-card-2"
        }`}
      >
        <LayoutGrid className="h-4 w-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
        Visuals
        <kbd className={`ml-0.5 hidden sm:inline ${KBD}`}>/</kbd>
      </button>

      {/* In a portal: the top bar is its own stacking context, which page content with a z-index could paint over */}
      {open && createPortal(
        <>
          <div className="fixed inset-x-0 bottom-0 z-[60] bg-black/20 dark:bg-black/50" style={{ top }} onClick={() => close()} aria-hidden="true" />
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-label="Visuals"
            onKeyDown={onKeyDown}
            style={{ top }}
            className="fixed inset-x-0 bottom-0 z-[70] flex flex-col border-y border-sw-line-2 bg-sw-card font-ui text-sw-body text-sw-text shadow-[var(--sw-shadow)] outline-none sm:bottom-auto sm:left-4 sm:right-auto sm:max-h-[min(640px,calc(100vh-88px))] sm:w-[min(1000px,calc(100vw-32px))] sm:border"
          >
            <div className="flex items-center gap-3 px-4 pb-2 pt-4">
              <label className="flex min-w-0 flex-1 items-center gap-2.5 border border-sw-line-2 bg-sw-inset px-3.5 py-2 text-sw-muted">
                <Search className="h-4 w-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
                <input
                  ref={inputRef}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActive(-1);
                  }}
                  placeholder="Search visuals"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
                  aria-label="Search visuals"
                  className="min-w-0 flex-1 bg-transparent text-[15px] text-sw-text outline-none placeholder:text-sw-muted"
                />
                <kbd className={`hidden sm:inline ${KBD}`}>Esc</kbd>
              </label>
              <Link href="/v" onClick={() => close(false)} className="hidden whitespace-nowrap text-sw-meta text-sw-muted hover:text-sw-text sm:inline">
                All visuals →
              </Link>
              <button type="button" onClick={() => close()} aria-label="Close" className="p-1 text-sw-muted hover:bg-sw-raise sm:hidden">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div id={listId} role="listbox" aria-label="Visuals" className="flex-1 overflow-y-auto px-4 pb-4">
              {groups.length === 0 && <div className="px-1.5 py-6 text-sw-muted">No visual matches “{query.trim()}”.</div>}
              {groups.map((g) => (
                <div key={g.id} role="group" aria-labelledby={`${listId}-cat-${g.id}`}>
                  <h4 id={`${listId}-cat-${g.id}`} className="mx-1 mb-2 mt-4 text-sw-label font-semibold uppercase tracking-[0.06em] text-sw-muted">
                    {g.label}
                  </h4>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                    {g.entries.map((e) => {
                      const i = n++;
                      const here = e.id === current?.id;
                      const Icon = e.icon;
                      return (
                        <Link
                          key={e.id}
                          id={`${listId}-${i}`}
                          href={e.href}
                          role="option"
                          aria-selected={i === active}
                          aria-current={here ? "page" : undefined}
                          onClick={() => close(false)}
                          onMouseMove={() => i !== active && setActive(i)}
                          className={`flex min-w-0 items-start gap-3 border p-2.5 ${
                            i === active ? "border-sw-line-2 bg-sw-raise" : "border-transparent hover:border-sw-line-2 hover:bg-sw-raise"
                          } ${here ? "shadow-[inset_2px_0_0_var(--sw-text)]" : ""}`}
                        >
                          <span aria-hidden="true" className="grid h-11 w-16 shrink-0 place-items-center rounded-chip border border-sw-line bg-sw-inset text-sw-muted">
                            <Icon className="h-5 w-5" strokeWidth={1.5} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-[7px] font-semibold">
                              {e.title} <SwBadge status={e.status} />
                            </span>
                            <span className="mt-[3px] line-clamp-2 text-sw-meta text-sw-muted">{e.description}</span>
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-sw-line px-4 py-2.5 text-sw-meta text-sw-muted">
              <span className="flex items-center gap-1.5">
                <SwBadge status="lab" /> early, not yet verified
                <span className="text-sw-dim">·</span>
                <SwBadge status="beta" /> verified, still changing
              </span>
              <span className="hidden sm:inline">↑↓ to move · Enter to open · Esc to close</span>
            </div>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}
