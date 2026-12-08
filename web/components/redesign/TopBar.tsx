"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import ModeToggle from "../ModeToggle";
import { GitHubLink, HeaderOverflowMenu } from "../HeaderOverflowMenu";
import { PoolFilterDropdown } from "../PoolFilterDropdown";
import { usesPoolFilter } from "../Navigation";
import { breadcrumbFor } from "@/lib/breadcrumb";
import { Breadcrumb } from "./Breadcrumb";
import { ConnectionDot } from "./ConnectionDot";
import { RedesignVisualsMenu } from "./VisualsMenu";

// The redesign's top bar (#438), shown instead of components/Navigation.tsx when ENABLE_REDESIGN is on: logo, Home,
// the Visuals menu, the connection dot and, off Home, a breadcrumb. At the right, as in today's header: the Feeds
// filter (on pages that read it), the theme switch and the source link; on a phone the theme switch folds into "…"
// and the breadcrumb moves to a second line. A page's own controls (pause, settings) stay on the page (#386).

function Logo() {
  return (
    <span aria-hidden="true" className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-chip bg-sw-text">
      <i className="block h-3 w-3 rotate-45 bg-sw-bg" />
    </span>
  );
}

export default function TopBar({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const home = pathname === "/" || pathname === "/table";
  const hasCrumbs = breadcrumbFor(pathname).length > 0;

  return (
    <>
      {/* z-40: above the page (sticky block strip, panel tab, chart legend at z-10..30) so the header's dropdowns open
          over it; below the z-50 dialogs. */}
      <header data-topbar className="relative z-40 w-full border-b border-sw-line bg-sw-bg font-ui text-sw-body text-sw-text">
        <div className="flex h-14 items-center gap-2 px-3 sm:gap-3 sm:px-5">
          <nav aria-label="Main" className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <Link href="/" aria-label="stratum.work home" className="flex shrink-0 items-center gap-2.5 pr-1 text-[15px] font-[650] tracking-[-0.01em]">
              <Logo />
              <span className="hidden sm:inline">stratum.work</span>
            </Link>
            <span aria-hidden="true" className="mx-1 h-[22px] w-px shrink-0 bg-sw-line-2 sm:mx-1.5" />
            <Link
              href="/"
              aria-current={home ? "page" : undefined}
              className={`shrink-0 px-2.5 py-[7px] transition-colors sm:px-3 ${
                home ? "bg-sw-raise text-sw-text" : "text-sw-text-2 hover:bg-sw-card-2 hover:text-sw-text"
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
        {hasCrumbs && <Breadcrumb className="flex border-t border-sw-line px-3 py-2 text-sw-meta md:hidden" />}
      </header>
      {children}
    </>
  );
}
