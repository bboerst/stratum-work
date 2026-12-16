"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { entryForPath, entryHref, groupByCategory, searchCatalog, type CatalogEntry } from "@/visuals/catalog";
import { useRedesign } from "@/lib/RedesignContext";

// The Visuals menu's state and keyboard handling (#338, #386), shared by the current top bar's view switcher and the
// redesign's Visuals menu (#438), which only draw it differently. `/` opens it from any page; arrow keys move, Enter
// opens, Esc closes.

/** A window event that opens the menu, e.g. from the redesign's "Visuals" breadcrumb. */
export const OPEN_VISUALS_EVENT = "stratum:open-visuals";

function typingIn(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/** `anchor`: the selector of the bar the menu opens under (its bottom edge is where the panel starts). */
export function useVisualsMenu(anchor = "nav") {
  const pathname = usePathname();
  const router = useRouter();
  const redesign = useRedesign();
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

  // with the redesign on, `/` is its Home (no catalog entry) and the Table is at /table
  const current = redesign && pathname === "/" ? undefined : entryForPath(pathname);

  const groups = useMemo(() => groupByCategory(searchCatalog(query)), [query]);
  const flat = useMemo(() => groups.flatMap((g) => g.entries), [groups]);

  const show = useCallback((withKeyboard: boolean) => {
    focusSearch.current = withKeyboard;
    const navBottom = buttonRef.current?.closest(anchor)?.getBoundingClientRect().bottom ?? 64;
    setTop(Math.max(0, navBottom));
    setQuery("");
    setActive(-1);
    setOpenOn(pathname);
  }, [pathname, anchor]);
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
    const onOpen = () => show(window.matchMedia("(pointer: fine)").matches);
    document.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_VISUALS_EVENT, onOpen);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_VISUALS_EVENT, onOpen);
    };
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
    router.push(entryHref(entry, redesign));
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

  /** The menu button's click: a tap doesn't focus the search box (it would pop up the phone's keyboard). */
  const onButtonClick = (e: React.MouseEvent) =>
    open ? close() : show(e.detail === 0 || window.matchMedia("(pointer: fine)").matches);

  return {
    open, show, close, query, setQuery, active, setActive, top, current, groups, flat,
    buttonRef, dialogRef, inputRef, listId, onKeyDown, onButtonClick,
  };
}
