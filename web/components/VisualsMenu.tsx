"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ChevronDown, LayoutGrid, Pin, Search, X } from "lucide-react";
import { entryForPath, groupByCategory, searchCatalog, type CatalogEntry } from "@/visuals/catalog";
import { StatusBadge } from "@/visuals/framework/StatusBadge";
import { isPinned } from "./navigationItems";

// The Visuals button and its menu (#338): search, then every catalog entry grouped by category. `/` opens it from any
// page; arrow keys move, Enter opens, Esc closes. On a phone it's a full-screen sheet.

function typingIn(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

export function VisualsMenu() {
  const pathname = usePathname();
  const router = useRouter();
  // The path the menu was opened on: following a link changes the path, which closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  // Where the panel starts: just below the top bar, or the top of the screen once the bar has scrolled away.
  const [top, setTop] = useState(64);
  // Whether opening should put the cursor in the search box: yes from `/` or with a mouse; not from a tap, where
  // focusing it would pop up the phone's keyboard over the list
  const focusSearch = useRef(true);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const current = entryForPath(pathname);
  const onIndex = pathname === "/v";
  const showCurrent = current && !isPinned(current);

  const groups = useMemo(() => groupByCategory(searchCatalog(query)), [query]);
  const flat = useMemo(() => groups.flatMap((g) => g.entries), [groups]);

  const show = useCallback((withKeyboard: boolean) => {
    focusSearch.current = withKeyboard;
    const navBottom = buttonRef.current?.closest("nav")?.getBoundingClientRect().bottom ?? 64;
    setTop(Math.max(0, navBottom));
    setQuery("");
    setActive(-1);
    setOpenOn(pathname);
  }, [pathname]);
  const close = useCallback((restoreFocus = true) => {
    setOpenOn(null);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  // `/` opens the menu from anywhere, unless the viewer is typing somewhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
      e.preventDefault();
      show(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [show]);

  // Lock the page's scroll while open
  useEffect(() => {
    if (!open) return;
    // without the search box focused, the dialog takes focus so arrows and Esc still work
    (focusSearch.current ? inputRef.current : dialogRef.current)?.focus({ preventScroll: true });
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // Keep the keyboard selection in view
  useEffect(() => {
    if (active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);

  const go = (entry: CatalogEntry) => {
    close(false);
    router.push(entry.href);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(flat.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && flat.length > 0 && (e.target === inputRef.current || e.target === dialogRef.current)) {
      // only from the search box or the dialog itself: a focused link or button keeps its own Enter
      e.preventDefault();
      go(flat[Math.max(0, active)]);
    }
  };

  const ButtonIcon = showCurrent ? current.icon : LayoutGrid;
  let n = 0;

  return (
    <>
      <div className="h-6 w-px shrink-0 bg-border mx-1" aria-hidden="true" />
      <button
        ref={buttonRef}
        type="button"
        onClick={(e) => (open ? close() : show(e.detail === 0 || window.matchMedia("(pointer: fine)").matches))}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${showCurrent ? current.title : "All visuals"} (press /)`}
        aria-label={showCurrent ? `Visuals: ${current.title}` : "Visuals"}
        className={`flex shrink-0 items-center gap-2 rounded-md border px-2 py-2 text-sm font-medium transition-colors xl:px-3 ${
          showCurrent || onIndex ? "nav-active" : open ? "bg-muted text-foreground" : "text-foreground hover:bg-muted"
        }`}
      >
        <ButtonIcon className="h-4 w-4 shrink-0" />
        {/* On a phone the page's own controls leave no room for a name: icon only, the name is in the tooltip */}
        <span className="hidden truncate sm:inline sm:max-w-[14rem]">{showCurrent ? current.title : "Visuals"}</span>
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
                        className={`group flex items-start gap-2.5 rounded-md px-2 py-[7px] ${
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
                        {isPinned(e) && (
                          <span title="Pinned in the top bar" className="ml-auto text-muted-foreground opacity-0 group-hover:opacity-80">
                            <Pin className="h-4 w-4" />
                          </span>
                        )}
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
