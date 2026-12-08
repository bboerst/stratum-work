"use client";

import React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { ChevronDown, LayoutGrid, Search, X } from "lucide-react";
import { StatusBadge } from "@/visuals/framework/StatusBadge";
import { useVisualsMenu } from "./useVisualsMenu";

// The view switcher (#338, #386): a button naming the view you're on, opening a menu with search, then every catalog
// entry grouped by category. `/` opens it from any page; arrow keys move, Enter opens, Esc closes. On a phone it's a
// full-screen sheet. State and keys: useVisualsMenu (shared with the redesign's menu, components/redesign/).

export function VisualsMenu() {
  const {
    open, close, query, setQuery, active, setActive, top, current, groups,
    buttonRef, dialogRef, inputRef, listId, onKeyDown, onButtonClick,
  } = useVisualsMenu();

  const ButtonIcon = current ? current.icon : LayoutGrid;
  let n = 0;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={onButtonClick}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Switch view (press /)"
        aria-label={`View: ${current ? current.title : "Visuals"}. Switch view`}
        className={`flex min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 text-sm font-medium text-foreground transition-colors sm:px-3 ${
          open ? "bg-muted" : "hover:bg-muted"
        }`}
      >
        <ButtonIcon className="h-4 w-4 shrink-0" />
        <span className="min-w-0 truncate sm:max-w-[16rem]">{current ? current.title : "Visuals"}</span>
        <ChevronDown className="h-4 w-4 shrink-0" />
      </button>

      {/* In a portal: the top bar is its own stacking context, which page content with a z-index could paint over */}
      {open && createPortal(
        <>
          <div className="fixed inset-x-0 bottom-0 z-[60] bg-black/25 dark:bg-black/55" style={{ top }} onClick={() => close()} aria-hidden="true" />
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-label="Visuals"
            onKeyDown={onKeyDown}
            style={{ top: Math.max(0, top - 4) }}
            className="fixed inset-x-0 bottom-0 z-[70] flex flex-col outline-none bg-card text-card-foreground border-y sm:bottom-auto sm:left-4 sm:right-auto sm:w-[min(760px,calc(100vw-32px))] sm:max-h-[min(640px,calc(100vh-80px))] sm:rounded-lg sm:border sm:shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
          >
            <div className="flex items-center gap-2 border-b p-3">
              <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border px-2.5 py-1.5 text-muted-foreground">
                <Search className="h-4 w-4 shrink-0" />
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
                  className="min-w-0 flex-1 bg-transparent text-foreground outline-none"
                />
                <kbd className="hidden rounded border px-1.5 text-[11px] sm:inline">/</kbd>
              </label>
              <Link href="/v" onClick={() => close(false)} className="whitespace-nowrap text-xs text-muted-foreground hover:text-foreground">
                All visuals →
              </Link>
              <button type="button" onClick={() => close()} aria-label="Close" className="rounded p-1 text-muted-foreground hover:bg-muted sm:hidden">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div id={listId} role="listbox" aria-label="Visuals" className="flex-1 overflow-y-auto px-3 pb-3 pt-2 sm:columns-2 sm:gap-5">
              {groups.length === 0 && <div className="px-2 py-6 text-muted-foreground">No visual matches “{query.trim()}”.</div>}
              {groups.map((g) => (
                <div key={g.id} role="group" aria-labelledby={`${listId}-cat-${g.id}`} className="mb-2 break-inside-avoid pt-1.5">
                  <h4 id={`${listId}-cat-${g.id}`} className="mb-1 px-2 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                    {g.label}
                  </h4>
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
                        onClick={() => close(false)}
                        onMouseMove={() => i !== active && setActive(i)}
                        className={`flex items-start gap-2.5 rounded-md px-2 py-[7px] ${
                          here ? "nav-active" : i === active ? "bg-muted" : "hover:bg-muted"
                        }`}
                      >
                        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${here ? "" : "text-muted-foreground"}`} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 font-medium">
                            {e.title} <StatusBadge status={e.status} />
                          </div>
                          <div className={`mt-0.5 line-clamp-1 text-xs leading-snug ${here ? "opacity-75" : "text-muted-foreground"}`}>
                            {e.description}
                          </div>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between gap-2 border-t px-3.5 py-2.5 text-xs text-muted-foreground">
              <span>
                <StatusBadge status="lab" /> = early, not yet verified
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
