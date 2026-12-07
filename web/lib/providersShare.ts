import { cache } from "react";
import type { Metadata } from "next";
import { shareMetadata, siteOrigin } from "./forksShare";
import { loadProviders } from "./providersSummary";
import {
  PROVIDERS_DESCRIPTION, PROVIDERS_TITLE, epochColumns, epochDescription, epochFirst, epochPath, epochTitle, lastFullEpoch,
  parseProvidersHeight, poolColours, type EpochColumn, type PoolColours, type ProvidersData,
} from "./providersPage";

export const PROVIDERS_IMAGE_ALT = "Template providers on stratum.work: blocks per provider and the feeds each serves";
export const EPOCH_IMAGE_ALT = "One difficulty epoch's template providers on stratum.work";

/**
 * The Template providers pages' server side: /providers/<height> resolved to its difficulty epoch (once per request:
 * generateMetadata, the page and the preview image share it), and the link-preview metadata (lib/forksShare.ts
 * shareMetadata; the images are the opengraph-image / twitter-image route handlers).
 */

export type ResolvedEpoch =
  | { status: "found"; column: EpochColumn; canonical: string; lastFull: boolean; colours: PoolColours }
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
  return { status: "found", column, canonical: epochPath(first), lastFull: lastFullEpoch(cols) === column, colours: poolColours(data.legend ?? []) };
}

/** Per request (React cache): the page, its metadata and its image resolve a link once. */
export const resolveEpochCached = cache((segment: string) => resolveEpoch(segment));

export async function providersIndexMetadata(): Promise<Metadata> {
  return shareMetadata({ title: PROVIDERS_TITLE, description: PROVIDERS_DESCRIPTION, path: "/providers", origin: await siteOrigin(),
    image: { path: "/providers", alt: PROVIDERS_IMAGE_ALT } });
}

/** An epoch link's metadata: its heights and its providers, or the page's own when there is no epoch to name. */
export function epochMetadata(r: ResolvedEpoch, origin: URL | undefined): Metadata {
  const page = { title: PROVIDERS_TITLE, description: PROVIDERS_DESCRIPTION, path: "/providers", origin };
  // a 404 (not a height, or an epoch that isn't counted) has nothing to preview
  if (r.status === "invalid" || r.status === "none") return shareMetadata(page);
  // nothing to read on the server: the page asks the API, so its preview is the page's own card
  if (r.status !== "found") return shareMetadata({ ...page, image: { path: "/providers", alt: PROVIDERS_IMAGE_ALT } });
  return shareMetadata({ title: epochTitle(r.column), description: epochDescription(r.column), path: r.canonical, origin,
    image: { path: r.canonical, alt: EPOCH_IMAGE_ALT } });
}
