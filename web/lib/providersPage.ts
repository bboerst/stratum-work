import { fitName, nameList } from "./forksCard";
import { SITE_NAME, fmtInt } from "./forksPath";
import { EPOCH_BLOCKS, GREY, PALETTE, type GroupKind, type TemplateGroup, type TemplateProviders } from "./templateProviders";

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
export const DEFAULT_PROVIDERS_RANGE: ProvidersRange = "26e";
const RANGE_EPOCHS: Record<ProvidersRange, number | null> = { "6e": 6, "26e": 26, all: null };

/** What these functions read of the API's answer (or of the summary on the server). */
export type ProvidersData = Pick<TemplateProviders, "columns" | "tip_height">;

/** One difficulty epoch's column, with its heights worked out. */
export interface EpochColumn {
  first: number;                 // the epoch's first height
  last: number;                  // its last height, or our tip while it is the current epoch
  complete: boolean;             // all 2,016 blocks are in
  blocks: number;                // blocks counted in it
  title: string;                 // the API's: its range and dates (dates only on hover)
  groups: TemplateGroup[];
}

/**
 * The epoch columns, oldest first, without "now" (the last 144 blocks). A column's label is its epoch's first height
 * ("977,760"); anything else is skipped.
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
    out.push({ first, last: complete ? end : Math.min(end, tip ?? first + c.tot - 1), complete, blocks: c.tot, title: c.title, groups: c.groups });
  }
  return out.sort((a, b) => a.first - b.first);
}

/** The epoch the page opens on: the last full one (the current epoch's counts still move); the last one if none is full. */
export function lastFullEpoch(cols: readonly EpochColumn[]): EpochColumn | null {
  for (let i = cols.length - 1; i >= 0; i--) if (cols[i].complete) return cols[i];
  return cols[cols.length - 1] ?? null;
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
/** A provider of its own colour, "others" (the providers without one, together), miner-built, or blocks we can't place. */
export type SegmentKind = "provider" | "others" | "miner" | "unplaced";
export interface Segment {
  key: string;                   // the same provider's key in every column: its colour
  kind: SegmentKind;
  colour: string;                // the API's; the page draws "unplaced" in a theme colour instead
  hatched: boolean;              // its templates pay more than one pool
  n: number;
  groups: TemplateGroup[];       // one, or the groups drawn together
}

const paletteRank = (colour: string) => { const i = PALETTE.indexOf(colour); return i < 0 ? PALETTE.length : i; };
const segmentKind = (g: TemplateGroup): SegmentKind =>
  g.kind === "miner" ? "miner" : g.kind === "other" ? "unplaced" : g.colour === GREY ? "others" : "provider";
const KIND_RANK: Record<SegmentKind, number> = { provider: 0, others: 1, miner: 2, unplaced: 3 };

/**
 * One column's stack, bottom first, in the same order in every column so a provider's band can be followed: the
 * providers with a colour in the palette's order, the other providers as one grey band, miner-built, then the blocks
 * that are on no feed of ours or unidentified.
 */
export function columnSegments(c: Pick<EpochColumn, "groups">): Segment[] {
  const by = new Map<string, Segment>();
  for (const g of c.groups) {
    if (g.n <= 0) continue;
    const kind = segmentKind(g);
    const key = kind === "provider" ? g.colour : kind;
    const s = by.get(key);
    if (s) { s.n += g.n; s.groups.push(g); s.hatched ||= g.hatched; }
    else by.set(key, { key, kind, colour: g.colour, hatched: g.hatched, n: g.n, groups: [g] });
  }
  return [...by.values()].sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || paletteRank(a.colour) - paletteRank(b.colour));
}

export interface LegendItem { key: string; kind: SegmentKind; name: string; colour: string }
export const OTHERS_LABEL = "other providers";
export const MINER_LABEL = "miner-built";
export const UNPLACED_LABEL = "not on our feeds, unidentified";

/**
 * The legend for the columns shown: only what appears in them, in the stack's order. A colour's name is the API
 * legend's (the pool the colour follows), so it is the same provider in every column.
 */
export function chartLegend(cols: readonly Pick<EpochColumn, "groups">[], legend: TemplateProviders["legend"]): LegendItem[] {
  const seen = new Map<string, Segment>();
  for (const c of cols) for (const s of columnSegments(c)) if (!seen.has(s.key)) seen.set(s.key, s);
  const nameOf = new Map(legend.map(l => [l.colour, l.name]));
  return [...seen.values()]
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || paletteRank(a.colour) - paletteRank(b.colour))
    .map(s => ({
      key: s.key, kind: s.kind, colour: s.colour,
      name: s.kind === "provider" ? nameOf.get(s.colour) ?? s.groups[0].pools[0] ?? s.groups[0].name
        : s.kind === "others" ? OTHERS_LABEL : s.kind === "miner" ? MINER_LABEL : UNPLACED_LABEL,
    }));
}

// --- one epoch ------------------------------------------------------------------------------------------------------
export interface ProviderRow {
  key: string;
  kind: GroupKind;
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
}

export interface EpochDetail {
  rows: ProviderRow[];           // as the API orders them: most blocks first, the blocks we can't place last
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

/** One epoch's template providers as the page lists them. */
export function epochDetail(c: EpochColumn): EpochDetail {
  const most = Math.max(1, ...c.groups.map(g => g.n));
  const rows = c.groups.filter(g => g.n > 0).map((g, i): ProviderRow => ({
    key: `${g.kind}:${g.name}:${i}`, kind: g.kind, name: g.name, colour: g.colour, hatched: g.hatched, blocks: g.n,
    share: pct(g.n, c.blocks), width: g.n / most, feeds: g.feeds, pays: g.payers,
    creators: g.kind === "miner" ? creatorList(g.creators) : null, via: g.via.map(([pool]) => pool),
  }));
  const producers = rows.filter(r => r.kind === "producer");
  return {
    rows, providers: producers.length, feeds: new Set(producers.flatMap(r => r.feeds)).size,
    shared: producers.filter(r => r.feeds.length > 1).length,
  };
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

export interface CardRow { name: string; colour: string; hatched: boolean; share: string; feeds: string }
export interface ProvidersCard {
  heights: string;               // "blocks 975,744–977,759"
  note: string;                  // "last full epoch", "so far", or nothing
  bar: { colour: string; kind: SegmentKind; hatched: boolean; share: number }[];   // the epoch's column, left to right
  rows: CardRow[];               // up to CARD_ROWS providers, most blocks first: those serving several feeds, then the largest
  rest: string;                  // what the rows leave out: "2 more providers 3.8% · miner-built 2.6% · …"
}

/** The preview card of one epoch: its column as a bar, and its providers with their block share and feeds. */
export function providersCard(c: EpochColumn, lastFull: boolean): ProvidersCard {
  const d = epochDetail(c);
  const producers = d.rows.filter(r => r.kind === "producer");
  // a row for every provider that serves several feeds (what the card is for), then for those with the most blocks
  const picked = new Set(producers.filter(r => r.feeds.length > 1).slice(0, CARD_ROWS));
  for (const r of producers) { if (picked.size >= CARD_ROWS) break; picked.add(r); }
  const shown = producers.filter(r => picked.has(r));
  const left = producers.filter(r => !picked.has(r));
  const sum = (rs: ProviderRow[]) => rs.reduce((s, r) => s + r.blocks, 0);
  const rest: string[] = [];
  if (left.length) rest.push(`${plural(left.length, "more provider")} ${pct(sum(left), c.blocks)}`);
  const miner = d.rows.filter(r => r.kind === "miner");
  if (miner.length) rest.push(`${MINER_LABEL} ${pct(sum(miner), c.blocks)}`);
  for (const r of d.rows.filter(r => r.kind === "other")) rest.push(`${r.name} ${r.share}`);
  return {
    heights: epochHeights(c).replace(/ so far$/, ""),
    note: c.complete ? (lastFull ? "last full epoch" : "") : "so far",
    bar: columnSegments(c).map(s => ({ colour: s.colour, kind: s.kind, hatched: s.hatched, share: c.blocks > 0 ? s.n / c.blocks : 0 })),
    rows: shown.map(r => ({
      name: fitName(r.name, CARD_NAME_CHARS), colour: r.colour, hatched: r.hatched, share: r.share,
      feeds: nameList(r.feeds, CARD_FEED_CHARS),
    })),
    rest: rest.join(" · "),
  };
}
