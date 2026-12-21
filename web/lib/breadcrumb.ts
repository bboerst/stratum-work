import { entryForPath, type CatalogEntry } from "@/visuals/catalog";

// The redesign's breadcrumb (#438): where a page sits, shown in the top bar on every page but Home. Pure, so it's
// unit-tested; the component only draws it.

export interface Crumb {
  label: string;
  /** A link, or "visuals" for the crumb that opens the Visuals menu; absent for the current page. */
  href?: string | "visuals";
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Thousands separators for a block height, as everywhere on the site. */
function height(segment: string): string {
  return /^\d+$/.test(segment) ? Number(segment).toLocaleString("en-US") : decode(segment);
}

/** The trail for a path: empty on Home, else Visuals / <view> [/ <sub-page>…], the last crumb unlinked. */
export function breadcrumbFor(pathname: string, entries?: CatalogEntry[]): Crumb[] {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return [];
  const parts = path.split("/").filter(Boolean);
  const visuals: Crumb = { label: "Visuals", href: "visuals" };
  if (path === "/table") return [visuals, { label: "Table" }];

  // A past block's page and a pool's template page belong to the live table (Home), not to a visual
  if (parts[0] === "height" && parts[1]) return [{ label: "Blocks", href: "/" }, { label: height(parts[1]) }];
  if (parts[0] === "template" && parts[1]) return [{ label: "Templates", href: "/" }, { label: decode(parts[1]) }];
  if (path === "/v") return [{ label: "All visuals" }];
  if (path === "/infra") return [{ label: "Infra" }];

  const entry = entryForPath(path, entries);
  if (!entry) return [{ label: decode(parts[parts.length - 1]) }];
  const below = path === entry.href ? [] : path.slice(entry.href.length).split("/").filter(Boolean);
  if (!below.length) return [visuals, { label: entry.title }];
  return [
    visuals,
    { label: entry.title, href: entry.href },
    ...below.map((s, i) => {
      const label = i === 0 ? height(s) : decode(s);
      return i === below.length - 1 ? { label } : { label, href: `${entry.href}/${below.slice(0, i + 1).join("/")}` };
    }),
  ];
}
