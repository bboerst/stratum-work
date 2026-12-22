/**
 * One colour per pool on the redesign's Home (#478): the Template providers chart and the live table's share bars use
 * the same map, so a pool is the same colour everywhere on the page. Fixed per name (not by rank), so a colour never
 * moves to another pool when the ranking changes. Never orange or red: Bitcoin orange marks the winning block in the
 * Forks tile and red marks invalid work. Drawn blended with the card colour (poolFill), so the hues stay quiet.
 * Pure, unit-tested in lib/__tests__/homeProviders.test.ts.
 */

export const POOL_COLOURS: Readonly<Record<string, string>> = {
  "Foundry USA": "#3b82f6",
  AntPool: "#a855f7",
  F2Pool: "#22c55e",
  ViaBTC: "#ec4899",
  SpiderPool: "#14b8a6",
  "MARA Pool": "#eab308",
  SECPOOL: "#38bdf8",
  Luxor: "#6366f1",
  "Binance Pool": "#84cc16",
  "SBI Crypto": "#d946ef",
  "Braiins Pool": "#06b6d4",
};

/** Miner-built templates: a light neutral, drawn at the top of a column. */
export const MINER_BUILT_COLOUR = "#e5e5e5";

/** For a pool without an entry: picked from these by its name, so it keeps its colour from visit to visit. */
export const SPARE_COLOURS: readonly string[] = ["#0ea5e9", "#10b981", "#8b5cf6", "#f472b6", "#a3e635", "#2dd4bf", "#818cf8", "#c084fc"];

/** A pool's colour: its own entry, else a spare one chosen by a hash of its name. */
export function poolColour(name: string): string {
  const own = POOL_COLOURS[name];
  if (own) return own;
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return SPARE_COLOURS[h % SPARE_COLOURS.length];
}

/** The colour as drawn: blended toward the theme's blend colour (--home-pool-mix and --home-pool-blend, per theme). */
export const poolFill = (colour: string) => `color-mix(in srgb, ${colour} var(--home-pool-mix, 85%), var(--home-pool-blend, var(--sw-card)))`;
