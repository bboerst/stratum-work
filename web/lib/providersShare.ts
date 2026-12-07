import { cache } from "react";
import type { Metadata } from "next";
import { shareMetadata, siteOrigin } from "./forksShare";
import { loadProviders } from "./providersSummary";
import {
  PROVIDERS_DESCRIPTION, PROVIDERS_TITLE, epochColumns, epochDescription, epochFirst, epochPath, epochTitle, lastFullEpoch,
  parseProvidersHeight, poolColours, rangeOfEpoch, type EpochColumn, type PoolColours, type ProvidersData, type ProvidersRange,
} from "./providersPage";

/**
 * The Template providers pages' server side: /providers/<height> resolved to its difficulty epoch (once per request:
 * generateMetadata, the page and the preview image share it), and the link-preview metadata (lib/forksShare.ts
 * shareMetadata; the images come from opengraph-image.tsx).
 */

export type ResolvedEpoch =
  | { status: "found"; column: EpochColumn; range: ProvidersRange; canonical: string; lastFull: boolean; colours: PoolColours }
  | { status: "none" }                    // the data was read and that epoch isn't counted: 404
  | { status: "no-data"; first: number }  // nothing to read (historical data off, or the read failed): the page asks the API
  | { status: "invalid" };                // not a height: 404

export async function resolveEpoch(segment: string, load: () => Promise<ProvidersData | null> = loadProviders): Promise<ResolvedEpoch> {
  const height = parseProvidersHeight(segment);
  if (height === null) return { status: "invalid" };
  const first = epochFirst(height);
  const data = await load();
  if (!data) return { status: "no-data", first };
  const cols = epochColumns(data);
  const column = cols.find(c => c.first === first);
  if (!column) return { status: "none" };
  return { status: "found", column, range: rangeOfEpoch(first, cols) ?? "all", canonical: epochPath(first), lastFull: lastFullEpoch(cols) === column, colours: poolColours(data.legend ?? []) };
}

/** Per request (React cache): the page, its metadata and its image resolve a link once. */
export const resolveEpochCached = cache((segment: string) => resolveEpoch(segment));

export async function providersIndexMetadata(): Promise<Metadata> {
  return shareMetadata({ title: PROVIDERS_TITLE, description: PROVIDERS_DESCRIPTION, path: "/providers", origin: await siteOrigin() });
}

/** An epoch link's metadata: its heights and its providers, or the page's own when there is no epoch to name. */
export function epochMetadata(r: ResolvedEpoch, origin: URL | undefined): Metadata {
  if (r.status !== "found") return shareMetadata({ title: PROVIDERS_TITLE, description: PROVIDERS_DESCRIPTION, path: "/providers", origin });
  return shareMetadata({ title: epochTitle(r.column), description: epochDescription(r.column), path: r.canonical, origin });
}
