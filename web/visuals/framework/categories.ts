// The closed list of categories that group visuals in the Visuals menu and on the /v index (#338), in display order.
// Categories never appear in URLs: a visual stays at /v/<id>, so moving one to another category breaks no links.
export const CATEGORIES = [
  { id: "live", label: "Live" },
  { id: "pools", label: "Pools & operators" },
  { id: "chain", label: "Chain & forks" },
] as const;

export type VisualCategory = (typeof CATEGORIES)[number]["id"];

export function categoryLabel(id: VisualCategory): string {
  return CATEGORIES.find((c) => c.id === id)!.label;
}
