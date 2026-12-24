"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import ModeToggle from "../ModeToggle";
import { GitHubLink, HeaderOverflowMenu } from "../HeaderOverflowMenu";
import { PoolFilterDropdown } from "../PoolFilterDropdown";
import { breadcrumbFor } from "@/lib/breadcrumb";
import { Breadcrumb } from "./Breadcrumb";
import { ConnectionDot } from "./ConnectionDot";
import { RedesignVisualsMenu } from "./VisualsMenu";

// The top bar (#438): the name, Home, the Visuals menu, the connection dot and, off Home, a breadcrumb. At the right:
// the Feeds filter (on pages that read it), the theme switch and the source link; on a phone the name alone links
// Home, the theme switch folds into "…" and the breadcrumb moves to a second line. A page's own controls (pause,
// settings) stay on the page (#386).

/** Pages that don't read the pool filter, so the Feeds button would do nothing there. */
export function usesPoolFilter(pathname: string): boolean {
  return !["/forks", "/providers"].some(p => pathname === p || pathname.startsWith(`${p}/`)) && pathname !== "/v";
}

export default function TopBar({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const home = pathname === "/"; // /table is the Table, reached from Visuals (#478)
  const hasCrumbs = breadcrumbFor(pathname).length > 0;

  return (
    <>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:border focus:border-sw-line-2 focus:bg-sw-card focus:px-3 focus:py-1.5 focus:font-ui focus:text-sw-body focus:text-sw-text"
      >
        Skip to content
      </a>
      {/* z-40: above the page (sticky block strip, panel tab, chart legend at z-10..30) so the header's dropdowns open
          over it; below the z-50 dialogs. data-perf-signal tells perf/run.ts this build emits data-perf-ready (#362). */}
      <header data-topbar data-perf-signal="1" className="relative z-40 w-full border-b border-dashed border-sw-line-2 bg-sw-bg font-ui text-sw-body text-sw-text">
        <div className="flex h-14 items-center gap-2 px-3 sm:gap-3 sm:px-5">
          <nav aria-label="Main" className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <Link href="/" aria-label="stratum.work home" className="flex shrink-0 items-center gap-2.5 pr-1 text-[14px] font-bold">
              stratum.work
            </Link>
            <span aria-hidden="true" className="mx-1 hidden h-[22px] w-px shrink-0 bg-sw-line-2 sm:mx-1.5 sm:block" />
            <Link
              href="/"
              aria-current={home ? "page" : undefined}
              className={`hidden shrink-0 px-2.5 py-[5px] transition-colors sm:block ${
                home ? "text-sw-text underline underline-offset-[5px]" : "text-sw-text-2 hover:bg-sw-raise hover:text-sw-text"
              }`}
            >
              Home
            </Link>
            <RedesignVisualsMenu />
            <ConnectionDot />
          </nav>
          <Breadcrumb className="ml-1 hidden md:flex" />
          <div className="flex-1" />
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            {usesPoolFilter(pathname) && <PoolFilterDropdown />}
            <div className="hidden items-center sm:flex">
              <ModeToggle />
            </div>
            <GitHubLink />
            <HeaderOverflowMenu />
          </div>
        </div>
        {hasCrumbs && <Breadcrumb className="flex border-t border-dashed border-sw-line-2 px-3 py-2 text-sw-meta md:hidden" />}
      </header>
      <div id="main-content">{children}</div>
    </>
  );
}
