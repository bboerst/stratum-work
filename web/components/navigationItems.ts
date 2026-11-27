import { catalog, type CatalogEntry } from "@/visuals/catalog";

// The top bar pins a short, hand-picked list; every other visual is in the Visuals menu (#338).
const PINNED_IDS = ["table", "timing", "sankey", "forks"];

export const pinnedItems: CatalogEntry[] = PINNED_IDS.map((id) => catalog.find((e) => e.id === id)!);

export function isPinned(entry: CatalogEntry): boolean {
  return PINNED_IDS.includes(entry.id);
}
