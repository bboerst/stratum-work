import { Layers, Network, ScatterChart, Table, Workflow } from "lucide-react";
import { CATEGORIES, categoryLabel, type VisualCategory } from "./framework/categories";
import type { VisualMeta } from "./framework/types";
import { visuals } from "./registry";

// One list of everything the view switcher and the /v index show (#338, #386): the pages that predate the visual framework
// (their own routes) and every registered visual (/v/<id>). Metadata only, so importing it costs titles and icons.
// The Infra page (/infra) is served but not listed.

export interface CatalogEntry extends VisualMeta {
  href: string;
  /** Other paths that belong to this entry, so the view switcher names it there (a past height's table). */
  alsoAt?: string[];
}

const pages: CatalogEntry[] = [
  { id: "table", href: "/", alsoAt: ["/table", "/height", "/template"], title: "Table", icon: Table, status: "stable", category: "live",
    description: "Every template as it arrives, with the timing chart." },
  { id: "timing", href: "/timing", title: "Timing", icon: ScatterChart, status: "stable", category: "live",
    description: "When each pool sent each template, full screen." },
  { id: "sankey", href: "/sankey", title: "Sankey", icon: Workflow, status: "stable", category: "live",
    description: "Pools linked by the merkle branches their current templates share." },
  { id: "providers", href: "/providers", title: "Template providers", icon: Network, status: "beta", category: "pools",
    description: "Who builds the templates: block share per template provider by epoch, and the feeds each serves." },
  { id: "forks", href: "/forks", title: "Forks", icon: Layers, status: "stable", category: "chain",
    description: "Templates built on a block other than our best one, as episodes, with what each parent is." },
];

export const catalog: CatalogEntry[] = [...pages, ...visuals.map((v) => ({ ...v, href: `/v/${v.id}` }))];

/** Whether a path is `base` or one of its sub-paths (/forks/<height>); "/" matches only itself, not every path. */
function under(pathname: string, base: string): boolean {
  return pathname === base || (base !== "/" && pathname.startsWith(`${base}/`));
}

/** The entry a path belongs to: its own page or a sub-path, or one of the entry's `alsoAt` paths. */
export function entryForPath(pathname: string, entries: CatalogEntry[] = catalog): CatalogEntry | undefined {
  return entries.find((e) => under(pathname, e.href) || (e.alsoAt ?? []).some((p) => under(pathname, p)));
}

/** Entries matching a search: every word must appear in the title, description or category label. */
export function searchCatalog(query: string, entries: CatalogEntry[] = catalog): CatalogEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((e) => {
    const text = `${e.title} ${e.description} ${categoryLabel(e.category)}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** Entries by category, in the categories' order; empty categories are left out. Within one, catalog order. */
export function groupByCategory(entries: CatalogEntry[]): { id: VisualCategory; label: string; entries: CatalogEntry[] }[] {
  return CATEGORIES.map((c) => ({ id: c.id, label: c.label, entries: entries.filter((e) => e.category === c.id) })).filter(
    (g) => g.entries.length > 0,
  );
}

/**
 * Where an entry opens. With the redesign on, `/` is the redesign's Home, so the Table (today's Home) lives at /table
 * (#478); everything else opens at its own href.
 */
export function entryHref(entry: CatalogEntry, redesign: boolean): string {
  return redesign && entry.id === "table" ? "/table" : entry.href;
}
