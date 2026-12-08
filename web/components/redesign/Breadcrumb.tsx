"use client";

import React, { Fragment } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { breadcrumbFor } from "@/lib/breadcrumb";
import { OPEN_VISUALS_EVENT } from "../useVisualsMenu";

// Where a page sits (#438): nothing on Home; "Visuals / Forks", "Blocks / 979,214" elsewhere. "Visuals" opens the menu.
export function Breadcrumb({ className = "" }: { className?: string }) {
  const crumbs = breadcrumbFor(usePathname());
  if (!crumbs.length) return null;
  const link = "text-sw-muted transition-colors hover:text-sw-text";
  return (
    <ol aria-label="Where you are" className={`min-w-0 items-center gap-2 text-sw-body text-sw-muted ${className}`}>
      {crumbs.map((c, i) => (
        <Fragment key={i}>
          {i > 0 && <li aria-hidden="true" className="text-sw-dim">/</li>}
          <li className="min-w-0 truncate">
            {c.href === "visuals" ? (
              <button type="button" className={link} onClick={() => window.dispatchEvent(new Event(OPEN_VISUALS_EVENT))}>
                {c.label}
              </button>
            ) : c.href ? (
              <Link href={c.href} className={link}>{c.label}</Link>
            ) : (
              <span aria-current="page" className="font-medium text-sw-text">{c.label}</span>
            )}
          </li>
        </Fragment>
      ))}
    </ol>
  );
}
