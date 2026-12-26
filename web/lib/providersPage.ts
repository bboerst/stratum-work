import { fitName, nameList } from "./forksCard";
import { SITE_NAME, fmtInt } from "./forksPath";
import { EPOCH_BLOCKS, GREY, NOT_ON_FEEDS, PALETTE, SEVERAL_PROVIDERS, UNIDENTIFIED, type GroupKind, type TemplateGroup, type TemplateProviders } from "./templateProviders";

/**
 * What the Template providers page (components/Providers.tsx), its link previews and its preview card
 * (app/providers/ogImage.tsx) derive from /api/template-providers (lib/templateProviders.ts; docs/methodology.md,
 * "Template providers"). No database and no server imports: the page component uses it too. Pure, so the numbers and
 * the words are tested (lib/__tests__/providersPage.test.ts).
 *
 *   /providers             the chart, and the last full difficulty epoch's template providers
 *   /providers/<height>    the same with the epoch that holds that height selected (canonical: the epoch's first height)
 *
 * Never a payout script or address: a provider is named by pools and feeds only (lib/templateProviders.ts), and a
 * template creator whose name is an address is counted but not named (creatorList).
 */

export type ProvidersRange = "6e" | "26e" | "all";
export const PROVIDER_RANGES: readonly ProvidersRange[] = ["6e", "26e", "all"];
export const DEFAULT_PROVIDERS_RANGE: ProvidersRange = "all";
const RANGE_EPOCHS: Record<ProvidersRange, number | null> = { "6e": 6, "26e": 26, all: null };

/** What these functions read of the API's answer (or of the summary on the server); `legend` names the pools' colours. */
export type ProvidersData = Pick<TemplateProviders, "columns" | "tip_height"> & { legend?: TemplateProviders["legend"] };

/** One difficulty epoch's column, with its heights worked out. */
export interface EpochColumn {
  first: number;                 // the epoch's first height
  last: number;                  // its last height, or our tip while it is the current epoch
  complete: boolean;             // all 2,016 blocks are in
  blocks: number;                // blocks counted in it
  title: string;                 // the API's: its range and dates (dates only on hover)
  groups: TemplateGroup[];
  proven?: number;
  tiebreak?: number;
  by_name?: number;
  partial_pairs?: [number, number][];
  uncollected_since?: Record<string, number>;
}

/**
 * The epoch columns, oldest first. A column's label is its epoch's first height ("977,760"); anything else is skipped.
 */
export function epochColumns(data: ProvidersData): EpochColumn[] {
  const tip = data.tip_height;
  const out: EpochColumn[] = [];
  for (const c of data.columns) {
    if (!/^[0-9][0-9,]*$/.test(c.label)) continue;
    const first = Number(c.label.replace(/,/g, ""));
    if (!Number.isSafeInteger(first) || first % EPOCH_BLOCKS !== 0) continue;
    const end = first + EPOCH_BLOCKS - 1;
    const complete = tip !== null && tip >= end;
    out.push({
      first, last: complete ? end : Math.min(end, tip ?? first + c.tot - 1), complete, blocks: c.tot,
      title: c.title, groups: c.groups,
      ...(c.proven !== undefined ? { proven: c.proven, tiebreak: c.tiebreak, by_name: c.by_name } : {}),
      ...(c.partial_pairs ? { partial_pairs: c.partial_pairs } : {}),
      ...(c.uncollected_since ? { uncollected_since: c.uncollected_since } : {}),
    });
  }
  return out.sort((a, b) => a.first - b.first);
}

/** The last full epoch; the last one if none is full. */
export function lastFullEpoch(cols: readonly EpochColumn[]): EpochColumn | null {
  for (let i = cols.length - 1; i >= 0; i--) if (cols[i].complete) return cols[i];
  return cols[cols.length - 1] ?? null;
}

/** Blocks the current epoch needs before the page opens on it: a day's. Fewer are too few for its shares to mean much. */
export const CURRENT_MIN_BLOCKS = 144;
/**
 * The epoch the page and its preview image open on: the current one (its blocks so far, provisional) once it has
 * CURRENT_MIN_BLOCKS blocks, else the last full one.
 */
export function defaultEpoch(cols: readonly EpochColumn[]): EpochColumn | null {
  const last = cols[cols.length - 1];
  return last && !last.complete && last.blocks >= CURRENT_MIN_BLOCKS ? last : lastFullEpoch(cols);
}

// --- links ----------------------------------------------------------------------------------------------------------
export const epochFirst = (height: number) => Math.floor(height / EPOCH_BLOCKS) * EPOCH_BLOCKS;
export const epochPath = (first: number) => `/providers/${first}`;

/** The segment after /providers as a height; null when it isn't one (so the page 404s). */
export function parseProvidersHeight(segment: string): number | null {
  return /^(0|[1-9][0-9]{0,9})$/.test(segment) ? Number(segment) : null;
}

/**
 * The smallest range whose columns hold the epoch starting at `first`, counted from the newest column (so any range's
 * columns that have the epoch give the same answer); null when they don't have it.
 */
export function rangeOfEpoch(first: number, all: readonly EpochColumn[]): ProvidersRange | null {
  const i = all.findIndex(c => c.first === first);
  if (i < 0) return null;
  const back = all.length - i;
  return PROVIDER_RANGES.find(r => RANGE_EPOCHS[r] === null || back <= RANGE_EPOCHS[r]!) ?? "all";
}

// --- numbers and words ----------------------------------------------------------------------------------------------
/** A block share: "15.2%", "<0.1%" for a share that would round to nothing, "0%" for none. */
export function pct(n: number, total: number): string {
  if (total <= 0 || n <= 0) return "0%";
  const p = (n / total) * 100;
  if (p < 0.05) return "<0.1%";
  return `${p >= 99.95 ? "100" : p.toFixed(1)}%`;
}
export const plural = (n: number, one: string, many = `${one}s`) => `${fmtInt(n)} ${n === 1 ? one : many}`;

/** "blocks 975,744–977,759", and "so far" while the epoch is the current one. */
export function epochHeights(c: EpochColumn): string {
  return `blocks ${fmtInt(c.first)}–${fmtInt(c.last)}${c.complete ? "" : " so far"}`;
}

/** The dates in a column's title ("2026-11-14 to 2026-11-27"), for hovers; "" when it has none. */
export function epochDates(title: string): string {
  return /\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}$/.exec(title)?.[0] ?? "";
}

// --- the chart ------------------------------------------------------------------------------------------------------
/**
 * A provider of its own colour, "others" (the providers without one, together), miner-built, a pool with a colour
 * whose templates we didn't collect ("uncollected": its blocks, not a provider), or blocks we can't place.
 */
export type SegmentKind = "provider" | "others" | "miner" | "uncollected" | "unplaced";
export interface Segment {
  key: string;                   // the same provider's key in every column: its colour ("u:" + colour when uncollected)
  kind: SegmentKind;
  colour: string;                // the API's; the page draws "unplaced" in a theme colour instead, "uncollected" outlined
  hatched: boolean;              // its templates pay more than one pool
  n: number;
  groups: TemplateGroup[];       // one, or the groups drawn together
  pool?: string;                 // uncollected: the pool
}

/**
 * The pools the colours follow (the API's legend: a lead pool's name and its palette colour). A pool whose templates we
 * didn't collect in an epoch keeps its colour there, outlined, so its band doesn't move the others: one rule for every
 * pool with a colour; the rest of "not on our feeds" stays one band.
 */
export type PoolColours = ReadonlyMap<string, string>;
export const poolColours = (legend: TemplateProviders["legend"]): PoolColours =>
  new Map(legend.filter(l => PALETTE.includes(l.colour)).map(l => [l.name, l.colour]));

/** A "not on our feeds" group's blocks by pool, split into the pools with a colour (most blocks first) and the rest. */
export function uncollected(g: TemplateGroup, colours: PoolColours): { coloured: { pool: string; colour: string; n: number }[]; rest: [string, number][]; restN: number } {
  const coloured: { pool: string; colour: string; n: number }[] = [];
  const rest: [string, number][] = [];
  if (g.kind !== "other" || g.name !== NOT_ON_FEEDS) return { coloured, rest, restN: g.n };
  for (const [pool, n] of g.via) {
    const colour = colours.get(pool);
    if (colour && n > 0) coloured.push({ pool, colour, n }); else rest.push([pool, n]);
  }
  return { coloured, rest, restN: g.n - coloured.reduce((s, c) => s + c.n, 0) };
}

const paletteRank = (colour: string) => { const i = PALETTE.indexOf(colour); return i < 0 ? PALETTE.length : i; };
const segmentKind = (g: TemplateGroup): SegmentKind =>
  g.kind === "miner" ? "miner" : g.kind === "other" ? "unplaced" : g.colour === GREY ? "others" : "provider";
// a pool's outlined band sits where its colour's provider band would: the bands above it don't jump between columns
const KIND_RANK: Record<SegmentKind, number> = { provider: 0, uncollected: 0, others: 1, miner: 2, unplaced: 3 };
const byStack = (a: Segment, b: Segment) =>
  KIND_RANK[a.kind] - KIND_RANK[b.kind] || paletteRank(a.colour) - paletteRank(b.colour) || (a.kind === "uncollected" ? 1 : 0) - (b.kind === "uncollected" ? 1 : 0);

/**
 * One column's stack, bottom first, in the same order in every column so a provider's band can be followed: the
 * providers with a colour in the palette's order (a pool with that colour whose templates we didn't collect, outlined,
 * in the same place), the other providers as one grey band, miner-built, then the unplaced blocks (not on our feeds,
 * several providers, or unidentified). The bands add up to the column's blocks.
 */
export function columnSegments(c: Pick<EpochColumn, "groups">, colours: PoolColours = new Map()): Segment[] {
  const by = new Map<string, Segment>();
  const add = (key: string, kind: SegmentKind, colour: string, hatched: boolean, n: number, g: TemplateGroup, pool?: string) => {
    if (n <= 0) return;
    const s = by.get(key);
    if (s) { s.n += n; if (!s.groups.includes(g)) s.groups.push(g); s.hatched ||= hatched; }
    else by.set(key, { key, kind, colour, hatched, n, groups: [g], ...(pool ? { pool } : {}) });
  };
  for (const g of c.groups) {
    if (g.n <= 0) continue;
    const kind = segmentKind(g);
    if (kind !== "unplaced") { add(kind === "provider" ? g.colour : kind, kind, g.colour, g.hatched, g.n, g); continue; }
    const u = uncollected(g, colours);
    for (const x of u.coloured) add(`u:${x.colour}`, "uncollected", x.colour, false, x.n, g, x.pool);
    add("unplaced", "unplaced", g.colour, false, u.restN, g);
  }
  return [...by.values()].sort(byStack);
}

export interface LegendItem { key: string; kind: SegmentKind; name: string; colour: string }
export const OTHERS_LABEL = "other providers";
export const MINER_LABEL = "miner-built";
export const UNPLACED_LABEL = "not on our feeds, unidentified";
export const UNCOLLECTED_LABEL = "templates not collected";

const UNPLACED_ORDER: readonly string[] = [NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED];

function unplacedLegendName(names: ReadonlySet<string>): string {
  const ordered = [
    ...UNPLACED_ORDER.filter(n => names.has(n)),
    ...[...names].filter(n => !UNPLACED_ORDER.includes(n)).sort(),
  ];
  return ordered.length > 0 ? ordered.join(", ") : UNPLACED_LABEL;
}

/**
 * The legend for the columns shown: only what appears in them, in the stack's order. A colour's name is the API
 * legend's (the pool the colour follows), so it is the same provider in every column; a colour seen only outlined is
 * listed too, and the outline gets one entry of its own. The unplaced entry names only the unplaced kinds present.
 */
export function chartLegend(cols: readonly Pick<EpochColumn, "groups">[], legend: TemplateProviders["legend"]): LegendItem[] {
  const colours = poolColours(legend);
  const seen = new Map<string, Segment>();
  const unplacedNames = new Set<string>();
  let outlined = false;
  for (const c of cols) for (const s of columnSegments(c, colours)) {
    if (s.kind === "uncollected") outlined = true;
    if (s.kind === "unplaced") for (const g of s.groups) unplacedNames.add(g.name);
    const key = s.kind === "uncollected" ? s.colour : s.key;
    if (!seen.has(key)) seen.set(key, s.kind === "uncollected" ? { ...s, key, kind: "provider" } : s);
  }
  const nameOf = new Map(legend.map(l => [l.colour, l.name]));
  const items = [...seen.values()].sort(byStack).map((s): LegendItem => ({
    key: s.key, kind: s.kind, colour: s.colour,
    name: s.kind === "provider" ? nameOf.get(s.colour) ?? s.pool ?? s.groups[0].pools[0] ?? s.groups[0].name
      : s.kind === "others" ? OTHERS_LABEL : s.kind === "miner" ? MINER_LABEL : unplacedLegendName(unplacedNames),
  }));
  if (outlined) {
    const at = items.findIndex(i => i.kind === "unplaced");
    items.splice(at < 0 ? items.length : at, 0, { key: "uncollected", kind: "uncollected", name: UNCOLLECTED_LABEL, colour: GREY });
  }
  return items;
}

// --- one epoch ------------------------------------------------------------------------------------------------------
export interface ProviderRow {
  key: string;
  kind: GroupKind | "uncollected";   // uncollected: a pool with a colour whose templates we didn't collect (its blocks)
  name: string;                  // a label: the pool with the most blocks ("+N" further pools paid), not who runs it
  colour: string;
  hatched: boolean;
  blocks: number;
  share: string;                 // of the epoch's blocks
  width: number;                 // 0..1, of the row with the most blocks
  feeds: string[];               // the feeds it serves
  pays: string[];                // the pools its templates pay
  creators: string | null;       // miner-built: the template creators, most blocks first
  via: string[];                 // miner-built: the pools those blocks were mined through
  others: string | null;         // "not on our feeds": the pools left in it, by blocks
}

export interface EpochDetail {
  rows: ProviderRow[];           // most blocks first, the blocks we can't place last (rowsByShare)
  providers: number;             // template providers with a block in the epoch
  feeds: number;                 // the feeds they serve
  shared: number;                // providers serving more than one feed
}

// A name that is, or holds, a Bitcoin address or a script: bech32, base58, or 40 or more hex digits.
const ADDRESS = /(?:^|[^0-9a-z])(?:(?:bc|tb|bcrt)1[0-9a-z]{20,}|[13][1-9A-HJ-NP-Za-km-z]{25,34}|(?:0x)?[0-9a-f]{40,})(?![0-9a-z])/i;
export const looksLikeAddress = (name: string) => ADDRESS.test(name);

export const CREATORS_SHOWN = 12;
/**
 * The template creators of miner-built blocks as text: "Miner A 14, Miner B 11, +3 more". A creator named by an address
 * is counted but not named (the page shows no payout address), and only the first `max` are listed.
 */
export function creatorList(creators: readonly (readonly [string, number])[], max = CREATORS_SHOWN): string {
  const named = creators.filter(([name]) => !looksLikeAddress(name));
  const shown = named.slice(0, max).map(([name, n]) => `${name} ${fmtInt(n)}`);
  const byAddress = creators.length - named.length;
  const more = named.length - shown.length;
  if (more > 0) shown.push(`+${fmtInt(more)} more`);
  if (byAddress > 0) shown.push(`${fmtInt(byAddress)} named by an address`);
  return shown.join(", ");
}

/**
 * One epoch's rows as the page lists them, most blocks first: the template providers, miner-built and each pool with a
 * colour whose templates we didn't collect (as in the chart; its blocks, not a provider), then "not on our feeds" (the
 * other pools) and "unidentified" last.
 */
export function epochDetail(c: EpochColumn, colours: PoolColours = new Map()): EpochDetail {
  const placed = c.groups.filter(g => g.n > 0 && g.kind !== "other");
  const outlined: { pool: string; colour: string; n: number }[] = [];
  const others: { g: TemplateGroup; n: number; rest: [string, number][] }[] = [];
  for (const g of c.groups.filter(g => g.n > 0 && g.kind === "other")) {
    const u = uncollected(g, colours);
    outlined.push(...u.coloured);
    if (u.restN > 0) others.push({ g, n: u.restN, rest: u.rest });
  }
  const most = Math.max(1, ...placed.map(g => g.n), ...outlined.map(x => x.n), ...others.map(o => o.n));
  const base = { hatched: false, feeds: [], pays: [], creators: null, via: [], others: null };
  const rows: ProviderRow[] = [
    ...placed.map((g, i): ProviderRow => ({
      key: `${g.kind}:${g.name}:${i}`, kind: g.kind, name: g.name, colour: g.colour, hatched: g.hatched, blocks: g.n,
      share: pct(g.n, c.blocks), width: g.n / most, feeds: g.feeds, pays: g.payers,
      creators: g.kind === "miner" ? creatorList(g.creators) : null, via: g.via.map(([pool]) => pool), others: null,
    })),
    ...outlined.sort((a, b) => b.n - a.n).map((x): ProviderRow => ({
      ...base, key: `uncollected:${x.pool}`, kind: "uncollected", name: x.pool, colour: x.colour, blocks: x.n,
      share: pct(x.n, c.blocks), width: x.n / most,
    })),
    ...others.map(({ g, n, rest }): ProviderRow => ({
      ...base, key: `other:${g.name}`, kind: "other", name: g.name, colour: g.colour, blocks: n, share: pct(n, c.blocks),
      width: n / most, others: rest.length ? creatorList(rest) : null,
    })),
  ];
  const producers = rows.filter(r => r.kind === "producer");
  return {
    rows: rowsByShare(rows), providers: producers.length, feeds: new Set(producers.flatMap(r => r.feeds)).size,
    shared: producers.filter(r => r.feeds.length > 1).length,
  };
}

/** Rows by share, most blocks first; "not on our feeds" and "unidentified" (what is left) last. */
export function rowsByShare(rows: readonly ProviderRow[]): ProviderRow[] {
  const last = (r: ProviderRow) => (r.kind === "other" ? 1 : 0);
  return [...rows].sort((a, b) => last(a) - last(b) || b.blocks - a.blocks);
}

// --- link previews --------------------------------------------------------------------------------------------------
export const PROVIDERS_TITLE = `Template providers · ${SITE_NAME}`;
export const PROVIDERS_DESCRIPTION =
  "Which pools share a template provider: blocks per template provider by difficulty epoch, and the feeds each one " +
  "serves. Modelled from identical transaction sets; a provider's name is a label, not who runs it.";

export function epochTitle(c: EpochColumn): string {
  return `Template providers · ${epochHeights(c)} · ${SITE_NAME}`;
}

const SHARED_NAMED = 3;
/**
 * "Blocks 975,744–977,759: 9 template providers with blocks serve 16 feeds. One template provider serves Feed A,
 * Feed B (15.2% of blocks); one serves Feed C, Feed D (5.7%). Modelled from identical transaction sets."
 */
export function epochDescription(c: EpochColumn): string {
  const d = epochDetail(c);
  const shared = d.rows.filter(r => r.kind === "producer" && r.feeds.length > 1);
  const head = `${epochHeights(c).replace(/^b/, "B")}: ${plural(d.providers, "template provider")} with blocks ${d.providers === 1 ? "serves" : "serve"} ${plural(d.feeds, "feed")}.`;
  const named = shared.slice(0, SHARED_NAMED).map((r, i) =>
    `${i === 0 ? "One template provider" : "one"} serves ${r.feeds.join(", ")} (${r.share}${i === 0 ? " of blocks" : ""})`);
  const more = shared.length - named.length;
  const body = named.length === 0 ? " None serves more than one of our feeds."
    : ` ${named.join("; ")}${more > 0 ? `; ${fmtInt(more)} more serve several feeds` : ""}.`;
  return `${head}${body} Modelled from identical transaction sets.`;
}

// --- the preview card -----------------------------------------------------------------------------------------------
export const CARD_ROWS = 8;
/** Characters of a provider's label and of its feeds on one line of the card: its monospace at 25 px is 15 px a character. */
export const CARD_NAME_CHARS = 16;
export const CARD_FEED_CHARS = 42;
/** Characters of the rest line on one line of the card (its monospace at 21 px); a longer one wraps onto a second. */
export const CARD_REST_CHARS = 86;

export interface CardRow { name: string; colour: string; hatched: boolean; share: string; feeds: string }
export interface ProvidersCard {
  heights: string;               // "blocks 975,744–977,759"
  note: string;                  // "last full epoch", "so far", or nothing
  bar: { colour: string; kind: SegmentKind; hatched: boolean; share: number }[];   // the epoch's column, left to right
  rows: CardRow[];               // up to CARD_ROWS providers, most blocks first: those serving several feeds, then the largest
  rest: string;                  // what the rows leave out: "2 more providers 3.8% · miner-built 2.6% · …"
}

/** The preview card of one epoch: its column as a bar, and its providers with their block share and feeds. */
export function providersCard(c: EpochColumn, lastFull: boolean, colours: PoolColours = new Map()): ProvidersCard {
  const d = epochDetail(c, colours);
  const one = cardWith(c, d, lastFull, colours, CARD_ROWS);
  // a rest line too long for one line (a pool whose templates we didn't collect, named there) gets the last row's room
  return one.rest.length > CARD_REST_CHARS ? cardWith(c, d, lastFull, colours, CARD_ROWS - 1) : one;
}

function cardWith(c: EpochColumn, d: EpochDetail, lastFull: boolean, colours: PoolColours, rows: number): ProvidersCard {
  const producers = d.rows.filter(r => r.kind === "producer");
  // a row for every provider that serves several feeds (what the card is for), then for those with the most blocks
  const picked = new Set(producers.filter(r => r.feeds.length > 1).slice(0, rows));
  for (const r of producers) { if (picked.size >= rows) break; picked.add(r); }
  const shown = producers.filter(r => picked.has(r));
  const left = producers.filter(r => !picked.has(r));
  const sum = (rs: ProviderRow[]) => rs.reduce((s, r) => s + r.blocks, 0);
  const rest: string[] = [];
  if (left.length) rest.push(`${plural(left.length, "more provider")} ${pct(sum(left), c.blocks)}`);
  const miner = d.rows.filter(r => r.kind === "miner");
  if (miner.length) rest.push(`${MINER_LABEL} ${pct(sum(miner), c.blocks)}`);
  for (const r of d.rows.filter(r => r.kind === "uncollected")) rest.push(`${r.name} (${UNCOLLECTED_LABEL}) ${r.share}`);
  for (const r of d.rows.filter(r => r.kind === "other")) rest.push(`${r.name} ${r.share}`);
  return {
    heights: epochHeights(c).replace(/ so far$/, ""),
    note: c.complete ? (lastFull ? "last full epoch" : "") : "so far",
    bar: columnSegments(c, colours).map(s => ({ colour: s.colour, kind: s.kind, hatched: s.hatched, share: c.blocks > 0 ? s.n / c.blocks : 0 })),
    rows: shown.map(r => ({
      name: fitName(r.name, CARD_NAME_CHARS), colour: r.colour, hatched: r.hatched, share: r.share,
      feeds: nameList(r.feeds, CARD_FEED_CHARS),
    })),
    rest: rest.join(" · "),
  };
}
