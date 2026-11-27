import { Layers, ScatterChart, Table, Workflow } from "lucide-react";
import { CATEGORIES, categoryLabel, type VisualCategory } from "./framework/categories";
import type { VisualMeta } from "./framework/types";
import { visuals } from "./registry";

// One list of everything the Visuals menu and the /v index show (#338): the pages that predate the visual framework
// (their own routes) and every registered visual (/v/<id>). Metadata only, so importing it costs titles and icons.
// The Infra page (/infra) is served but not listed.

export interface CatalogEntry extends VisualMeta {
  href: string;
}

const pages: CatalogEntry[] = [
  { id: "table", href: "/", title: "Table", icon: Table, status: "stable", category: "live",
    description: "Every template as it arrives, with the timing chart." },
  { id: "timing", href: "/timing", title: "Timing", icon: ScatterChart, status: "stable", category: "live",
    description: "When each pool sent each template, full screen." },
  { id: "sankey", href: "/sankey", title: "Sankey", icon: Workflow, status: "stable", category: "live",
    description: "Pools linked by the merkle branches their current templates share." },
  { id: "forks", href: "/forks", title: "Forks", icon: Layers, status: "stable", category: "chain",
    description: "Templates built on a block other than our best one, as episodes, with what each parent is." },
];

export const catalog: CatalogEntry[] = [...pages, ...visuals.map((v) => ({ ...v, href: `/v/${v.id}` }))];

/** The entry a path belongs to: its own page, or one of its sub-paths (/forks/<height>), but not every path under /. */
export function entryForPath(pathname: string, entries: CatalogEntry[] = catalog): CatalogEntry | undefined {
  return entries.find((e) => pathname === e.href || (e.href !== "/" && pathname.startsWith(`${e.href}/`)));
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
