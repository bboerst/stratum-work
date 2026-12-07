import { cache } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { loadEpisodes } from "./forksSummary";
import type { Episode } from "./unknownParents";
import {
  FORKS_DESCRIPTION, FORKS_TITLE, SITE_NAME, episodeDescription, episodeTitle, parseForksPath, resolvePath, shortPath,
  type ShareRange,
} from "./forksPath";

/**
 * The Forks pages' server side: a short link resolved to its episode (once per request: generateMetadata, the page and
 * the preview image share it), and the link-preview metadata.
 */

export type Resolved =
  | { status: "found"; range: ShareRange; episode: Episode; canonical: string; exact: boolean }
  | { status: "none" }        // the data was read and has no episode at that height: 404
  | { status: "no-data" }     // nothing to read (historical data off, or the read failed): the page without a selection
  | { status: "invalid" };    // not a short link: 404

export async function resolveSegments(segments: string[], load = loadEpisodes): Promise<Resolved> {
  const path = parseForksPath(segments);
  if (!path) return { status: "invalid" };
  let read = false;
  const r = await resolvePath(path, async range => {
    const eps = await load(range);
    if (eps) read = true;
    return eps;
  });
  if (!r) return { status: read ? "none" : "no-data" };
  return { status: "found", range: r.range, episode: r.episode, canonical: shortPath(r.episode, r.episodes), exact: r.exact };
}

/** Per request (React cache): the page, its metadata and its image resolve a link once. */
export const resolveCached = cache((key: string) => resolveSegments(key.split("/")));

/**
 * The site's origin for absolute link-preview URLs, from the request (the same image serves every deployment):
 * SITE_URL when set, else the forwarded host and protocol, else the Host header.
 */
export async function siteOrigin(): Promise<URL | undefined> {
  if (process.env.SITE_URL) {
    try { return new URL(process.env.SITE_URL); } catch { /* fall through to the request */ }
  }
  const h = await headers();
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  const host = first(h.get("x-forwarded-host")) ?? first(h.get("host"));
  if (!host) return undefined;
  const proto = first(h.get("x-forwarded-proto")) ?? "http";
  try { return new URL(`${proto}://${host}`); } catch { return undefined; }
}

export const FORKS_IMAGE_ALT = "Forks on stratum.work";
export const EPISODE_IMAGE_ALT = "A fork episode on stratum.work";
/** The link-preview card's size (app/forks/ogImage.tsx, app/providers/ogImage.tsx). */
export const CARD_SIZE = { width: 1200, height: 630 } as const;

/**
 * Title, description, canonical URL and the OpenGraph / Twitter fields, with the card from `image`: the path whose
 * `/opengraph-image` and `/twitter-image` routes draw it (route handlers). A 404 passes none, so the not-found page
 * lists no image. (The opengraph-image file convention would add its tags to every page below it, 404s included, on
 * the server's own address: the not-found page doesn't take this metadataBase.)
 */
export function shareMetadata(o: {
  title: string; description: string; path: string; origin: URL | undefined; card?: "summary" | "summary_large_image";
  image?: { path: string; alt: string };
}): Metadata {
  const og = o.image ? [{ url: `${o.image.path}/opengraph-image`, ...CARD_SIZE, alt: o.image.alt, type: "image/png" }] : undefined;
  const tw = o.image ? [{ url: `${o.image.path}/twitter-image`, ...CARD_SIZE, alt: o.image.alt }] : undefined;
  return {
    metadataBase: o.origin,
    title: { absolute: o.title },
    description: o.description,
    alternates: { canonical: o.path },
    openGraph: { title: o.title, description: o.description, url: o.path, siteName: SITE_NAME, type: "website", ...(og ? { images: og } : {}) },
    twitter: { card: o.card ?? "summary_large_image", title: o.title, description: o.description, ...(tw ? { images: tw } : {}) },
  };
}

export async function forksIndexMetadata(): Promise<Metadata> {
  return shareMetadata({ title: FORKS_TITLE, description: FORKS_DESCRIPTION, path: "/forks", origin: await siteOrigin(),
    image: { path: "/forks", alt: FORKS_IMAGE_ALT } });
}

/** A short link's metadata: the episode's title and facts, or the page's own when there is no episode to name. */
export function episodeMetadata(r: Resolved, origin: URL | undefined): Metadata {
  // a 404 (not a short link, or no episode at that height) has nothing to preview
  if (r.status === "invalid" || r.status === "none") return shareMetadata({ title: FORKS_TITLE, description: FORKS_DESCRIPTION, path: "/forks", origin });
  // nothing to read: the page renders unselected, so its preview is the Forks card
  if (r.status !== "found") return shareMetadata({ title: FORKS_TITLE, description: FORKS_DESCRIPTION, path: "/forks", origin, image: { path: "/forks", alt: FORKS_IMAGE_ALT } });
  return shareMetadata({ title: episodeTitle(r.episode), description: episodeDescription(r.episode), path: r.canonical, origin,
    image: { path: r.canonical, alt: EPISODE_IMAGE_ALT } });
}
