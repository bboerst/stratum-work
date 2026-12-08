"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConnectionIndicator } from "./ConnectionIndicator";
import { PoolFilterDropdown } from "./PoolFilterDropdown";
import ModeToggle from "./ModeToggle";
import { GitHubLink, HeaderOverflowMenu } from "./HeaderOverflowMenu";
import { VisualsMenu } from "./VisualsMenu";

// The top bar holds only what means the same on every page (#386): the site name (home), one view switcher that
// names the view you're on, and site-wide settings. A page's own controls (pause, settings, panels) live on the page.

/** Pages that don't read the pool filter, so the Feeds button would do nothing there. */
export function usesPoolFilter(pathname: string): boolean {
  return !["/forks", "/providers"].some(p => pathname === p || pathname.startsWith(`${p}/`)) && pathname !== "/v";
}

interface NavigationProps {
  children: React.ReactNode;
}

export default function Navigation({ children }: NavigationProps) {
  const pathname = usePathname();

  return (
    <>
      {/* z-40: above everything on the page (sticky block strip, panel tab, chart legend at z-10..30) so the header's
          dropdowns (Feeds, "…") open over it; below the z-50 dialogs. */}
      <nav className="relative w-full z-40 bg-background">
        <div className="flex items-center gap-2 h-16 px-2 sm:gap-3 sm:px-4">
          <Link href="/" className="shrink-0 px-1 text-base font-semibold tracking-tight text-muted-foreground transition-colors hover:text-foreground sm:text-lg">
            stratum.work
          </Link>
          <VisualsMenu />
          <div className="flex-1" />
          <div className="flex shrink-0 items-center gap-1 sm:gap-3">
            <ConnectionIndicator />
            {usesPoolFilter(pathname) && <PoolFilterDropdown />}
            <div className="hidden sm:flex items-center gap-3">
              <ModeToggle />
            </div>
            <GitHubLink />
            <HeaderOverflowMenu />
          </div>
        </div>
      </nav>
      {children}
    </>
  );
}
