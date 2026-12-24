/**
 * The redesigned Block page (#459, #478; mockup docs/design/redesign/block-simple.html): the data shaping behind it.
 * Pure, unit-tested in lib/__tests__/blockPage.test.ts. The page reads /api/height-digest (the timeline, findings,
 * coverage), /api/block-template-matches (the template that became the block), the share of blocks per feed (the
 * band) and the height's templates (/api/mining-notify) for its raw list. docs/methodology.md, "The Block page".
 *
 * The timeline: per feed, its first template at the height and its first with transactions, after the earliest
 * reliable feed's first template (the digest's first_ms and empty_ms: receive times, not adjusted for network delay,
 * over every connection of the feed), to the block reaching our node. Only a feed we also hold a template from at the
 * height before is "reliable": for any other our collector may have connected mid-height, so its first template is only
 * an upper bound and it isn't placed (#104).
 */
import type { HeightDigest } from "./heightDigest";
import { blockArrivalMs } from "./blockArrival";
import type { SortedRow } from "@/types/tableTypes";
import { formatPrevBlockHash } from "@/utils/formatters";
import { coinbaseTagText, parseCoinbase } from "@/utils/coinbaseParser";

export const EPOCH_BLOCKS = 2016;

/** The difficulty epoch a height is in, and its position in it (1 … 2,016). */
export function epochOf(height: number): { epoch: number; block: number } {
  return { epoch: Math.floor(height / EPOCH_BLOCKS), block: (height % EPOCH_BLOCKS) + 1 };
}

// --- the timeline ----------------------------------------------------------------------------------------------------

export interface TimelineRow {
  feed: string;
  /** Its first template, ms after the earliest reliable feed's first template. */
  firstMs: number;
  /** Its first template with transactions (same zero); null: none at this height. Equal to firstMs when its first
   *  template had transactions. */
  withTxMs: number | null;
  /** Its first template was empty (the coinbase alone). */
  emptyFirst: boolean;
  /** When it first received the block's transaction set (same zero; verified match); null: it didn't, or no time. */
  matchMs: number | null;
}

export interface Timeline {
  /** Reliable feeds with a receive time, by first template (then name). */
  rows: TimelineRow[];
  /** The block reaching our node (same zero); null: no block, not seen live, or no zero. */
  blockMs: number | null;
  /** The axis's right end: the block, or the latest mark when that is later (or there is no block). */
  endMs: number;
  /** Feeds whose collector may have connected mid-height (no template from them at the height before): not placed. */
  midHeight: string[];
  /** Feeds only kind 'vpn' connections received templates from: no receive time to place. */
  untimed: string[];
}

/**
 * The timeline from the digest. `zeroMs`: when the zero was received (the digest's first_template_ms; the page falls
 * back to zeroFromRows for an older API), needed to place the block and the match on the same axis.
 */
export function blockTimeline(d: Pick<HeightDigest, "feeds" | "block">, zeroMs: number | null): Timeline {
  const blk = d.block;
  const seenMs = blockArrivalMs(blk);
  const blockMs = seenMs !== null && zeroMs !== null ? seenMs - zeroMs : null;
  const lead = new Map((blk?.match.state === "verified" ? blk.match.feeds : []).flatMap(f => (f.lead_ms === null ? [] : [[f.feed, f.lead_ms] as const])));
  const rows: TimelineRow[] = [];
  const midHeight: string[] = [];
  const untimed: string[] = [];
  for (const f of d.feeds) {
    if (f.first_ms === null) { if (f.templates > 0) untimed.push(f.feed); continue; }
    if (!f.reliable) { midHeight.push(f.feed); continue; }
    const l = lead.get(f.feed);
    rows.push({
      feed: f.feed, firstMs: f.first_ms, withTxMs: f.empty_ms === null ? null : f.first_ms + f.empty_ms,
      emptyFirst: f.empty_ms !== 0, matchMs: blockMs !== null && l !== undefined ? blockMs - l : null,
    });
  }
  rows.sort((a, b) => a.firstMs - b.firstMs || a.feed.localeCompare(b.feed));
  midHeight.sort((a, b) => a.localeCompare(b));
  untimed.sort((a, b) => a.localeCompare(b));
  const marks = rows.flatMap(r => [r.firstMs, r.withTxMs ?? 0, r.matchMs ?? 0]);
  return { rows, blockMs, endMs: Math.max(1, blockMs ?? 0, ...marks), midHeight, untimed };
}

/**
 * The digest's zero from the height's templates, for an API without first_template_ms: the earliest placed feed's
 * first receive time among `rows` minus its first_ms. null when none of the placed feeds has a row.
 */
export function zeroFromRows(d: Pick<HeightDigest, "feeds">, rows: readonly SortedRow[]): number | null {
  const first = new Map<string, number>();
  for (const r of rows) {
    if (r.vpn) continue;
    const t = rawUs(r);
    if (t === null) continue;
    const cur = first.get(r.pool_name);
    if (cur === undefined || t < cur) first.set(r.pool_name, t);
  }
  const placed = d.feeds.filter(f => f.reliable && f.first_ms !== null && first.has(f.feed))
    .sort((a, b) => (a.first_ms as number) - (b.first_ms as number));
  const f = placed[0];
  return f ? first.get(f.feed)! / 1000 - (f.first_ms as number) : null;
}

/**
 * Feeds that built only on a parent other than the active chain's block at height - 1 (a fork's other side): left out
 * of the band, which is the share of blocks building on that block. A feed on both can't be split by time from the
 * digest and counts from its first template.
 */
export function offChainFeeds(d: Pick<HeightDigest, "feeds" | "parents">): Set<string> {
  if (!d.parents.some(p => p.kind === "active")) return new Set();
  const other = new Map<string, number>();
  for (const p of d.parents) if (p.kind !== "active") for (const n of p.names) other.set(n, (other.get(n) ?? 0) + 1);
  return new Set(d.feeds.filter(f => (other.get(f.feed) ?? 0) > 0 && other.get(f.feed) === f.parents).map(f => f.feed));
}

export interface BandStep {
  /** From (ms, the timeline's zero), until the next step or the end. */
  t: number;
  /** Share of blocks (percent) of the feeds building with transactions, and on an empty template. */
  full: number;
  empty: number;
}

/**
 * The band over the timeline: at each moment, the summed weights (feedWeights: the share of blocks of the pool a
 * feed's templates pay, split over that pool's feeds) of the feeds building with transactions, and of those whose
 * templates so far were all empty. A feed counts from its first template; `skip` feeds never.
 */
export function bandSteps(rows: readonly TimelineRow[], weights: ReadonlyMap<string, number>, endMs: number,
  skip: ReadonlySet<string> = new Set()): BandStep[] {
  const counted = rows.filter(r => !skip.has(r.feed));
  const times = [...new Set([0, ...counted.flatMap(r => [r.firstMs, ...(r.withTxMs === null ? [] : [r.withTxMs])])])]
    .filter(t => t >= 0 && t < endMs).sort((a, b) => a - b);
  const out: BandStep[] = [];
  for (const t of times) {
    let full = 0, empty = 0;
    for (const r of counted) {
      if (r.firstMs > t) continue;
      const w = weights.get(r.feed) ?? 0;
      if (r.withTxMs !== null && r.withTxMs <= t) full += w; else empty += w;
    }
    const last = out.at(-1);
    if (last && last.full === full && last.empty === empty) continue;
    out.push({ t, full, empty });
  }
  return out;
}

/** The time axis's left edge: two machines' clocks can differ by about this much (docs/methodology.md, "Clocks"). */
export const AXIS_MIN_MS = 10;

export interface LogAxis {
  topMs: number;
  ticks: number[];
  /** A time's position, 0–100 (%); at or under AXIS_MIN_MS it is the left edge. */
  x: (ms: number) => number;
}

/** A log time axis from AXIS_MIN_MS to the first 1, 2 or 5 × a power of ten at or above `maxMs` (at least 1 s), ticks per decade. */
export function logAxis(maxMs: number): LogAxis {
  let decade = 1000, topMs = 1000;
  while (topMs < maxMs) {
    const next = [2, 5, 10].map(m => m * decade).find(t => t >= maxMs);
    if (next !== undefined) topMs = next; else decade *= 10;
    if (topMs >= maxMs) break;
  }
  const ticks: number[] = [];
  for (let t = AXIS_MIN_MS; t <= topMs; t *= 10) ticks.push(t);
  const span = Math.log10(topMs / AXIS_MIN_MS);
  const x = (ms: number) => (ms <= AXIS_MIN_MS ? 0 : Math.min(100, (Math.log10(ms / AXIS_MIN_MS) / span) * 100));
  return { topMs, ticks, x };
}

/** Gridlines between AXIS_MIN_MS and `topMs` at 1, 2 and 5 of each decade (decades are the major ones). */
export function logGrid(topMs: number): { ms: number; major: boolean }[] {
  const out: { ms: number; major: boolean }[] = [];
  for (let d = AXIS_MIN_MS; d <= topMs; d *= 10) {
    for (const m of [1, 2, 5]) if (d * m <= topMs) out.push({ ms: d * m, major: m === 1 });
  }
  return out;
}

/** A short time: "0 ms", "38 ms", "0.42 s", "3.2 s", "41 s", "8 min 41 s". */
export function shortSpan(ms: number): string {
  const a = Math.abs(ms), sign = ms < 0 ? "−" : "";
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  if (a < 10_000) return `${sign}${(a / 1000).toFixed(2)} s`;
  if (a < 90_000) return `${sign}${(a / 1000).toFixed(a < 20_000 ? 1 : 0)} s`;
  const s = Math.round(a / 1000);
  return `${sign}${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
}

// --- coverage --------------------------------------------------------------------------------------------------------

export interface Coverage {
  feeds: number;
  reliable: number;
  absent: { feed: string; prev: number }[];
}

export function coverage(d: Pick<HeightDigest, "feeds" | "absent_feeds">): Coverage {
  return { feeds: d.feeds.length, reliable: d.feeds.filter(f => f.reliable).length, absent: [...d.absent_feeds] };
}

// --- the raw template list ------------------------------------------------------------------------------------------

export type RawMode = "all" | "first" | "last";

/** A row's receive time as received (µs since the epoch; the row's timestamps are hex nanoseconds); null: unreadable. */
export function rawUs(r: Pick<SortedRow, "raw_timestamp" | "timestamp">): number | null {
  const ts = r.raw_timestamp ?? r.timestamp;
  if (!ts) return null;
  const hex = ts.startsWith("0x") || ts.startsWith("0X") ? ts.slice(2) : ts;
  if (/^[0-9a-f]+$/i.test(hex)) {
    const us = Number(BigInt("0x" + hex) / BigInt(1000));
    return us > 0 ? us : null;
  }
  const ms = Date.parse(ts.includes("T") && !/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(ts) ? ts + "Z" : ts);
  return Number.isFinite(ms) ? ms * 1000 : null;
}

/**
 * The rows the raw list shows, oldest first as received (not latency adjusted). `all`: every template; `first`: each
 * feed's earliest; `last`: each feed's latest received before the block reached our node (`blockSeenMs`; any when
 * that is unknown). A row only kind 'vpn' connections received is never a feed's first or last unless the feed has no
 * other, and comes after every other row (its time includes a tunnel).
 */
export function rawTemplates(rows: readonly SortedRow[], mode: RawMode, blockSeenMs: number | null): SortedRow[] {
  const t = (r: SortedRow) => rawUs(r) ?? 0;
  let out: SortedRow[];
  if (mode === "all") out = [...rows];
  else {
    const pick = new Map<string, SortedRow>();
    for (const r of rows) {
      if (mode === "last" && blockSeenMs !== null && !r.vpn && t(r) > blockSeenMs * 1000) continue;
      const cur = pick.get(r.pool_name);
      if (!cur || (cur.vpn && !r.vpn)) pick.set(r.pool_name, r);
      else if (!r.vpn && (mode === "first" ? t(r) < t(cur) : t(r) >= t(cur))) pick.set(r.pool_name, r);
    }
    out = [...pick.values()];
  }
  return out.sort((a, b) => Number(!!a.vpn) - Number(!!b.vpn) || t(a) - t(b) || a.pool_name.localeCompare(b.pool_name));
}

export interface RawRow {
  /** Received, UTC with ms ("14:21:41.566"); "" when unreadable. */
  utc: string;
  feed: string;
  /** Connections that received an exact copy, earliest first (with every connection read); [] otherwise. */
  conns: string[];
  prevHash: string;              // display order
  version: string;
  nbits: string;
  ntime: string;                 // hex, as sent
  ntimeUtc: string | null;       // decoded, "2026-12-15 14:21:41 UTC"
  cleanJobs: boolean;
  /** Every coinbase output added up, BTC with 8 decimals (not minus the subsidy); null: the coinbase didn't parse. */
  outputBtc: string | null;
  tag: string;                   // the pool's coinbase text tags (utils/coinbaseParser.ts)
  branches: number;
  set: string;                   // the transaction set (setKey); "" for an empty template
  firstBranch: string | null;
}

const hexOf = (v: unknown) => (typeof v === "string" ? v.replace(/^0x/i, "") : "");

/** A template as the raw list shows it. */
export function rawRow(r: SortedRow): RawRow {
  const us = rawUs(r);
  const ntime = hexOf(r.ntime);
  const nt = /^[0-9a-f]{1,8}$/i.test(ntime) ? parseInt(ntime, 16) : null;
  const parsed = parseCoinbase(r.coinbase1 ?? "", r.extranonce1 ?? "", Number(r.extranonce2_length ?? 0), r.coinbase2 ?? "", nt !== null ? { ntime: nt } : {});
  const total = parsed.ok && parsed.outputs.length ? parsed.outputs.reduce((n, o) => n + o.value, 0) : null;
  const branches = r.merkle_branches?.length ?? 0;
  return {
    utc: us === null ? "" : new Date(us / 1000).toISOString().slice(11, 23),
    feed: r.pool_name,
    conns: r.conns ?? [],
    prevHash: r.prev_hash ? formatPrevBlockHash(r.prev_hash) : "",
    version: hexOf(r.version),
    nbits: hexOf(r.nbits),
    ntime,
    ntimeUtc: nt === null ? null : `${new Date(nt * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`,
    cleanJobs: r.clean_jobs === true || r.clean_jobs === "true",
    outputBtc: total === null ? null : (total / 1e8).toFixed(8),
    tag: parsed.ok ? coinbaseTagText(parsed) : "",
    branches,
    set: branches ? r.merkle_branches.join(",") : "",
    firstBranch: branches ? r.merkle_branches[0] : null,
  };
}

/**
 * The block's transaction set among the rows: the set of the matched feeds' template received nearest the first
 * receive time of a verified match (`matches`: feed and µs). Display only (the ◆ in the list): the match itself is
 * verified server-side by the merkle path. null: no match, or no row of a matched feed.
 */
export function blockSetKey(rows: readonly SortedRow[], matches: readonly { feed: string; us: number }[]): string | null {
  let best: { d: number; key: string } | null = null;
  for (const m of matches) {
    for (const r of rows) {
      if (r.pool_name !== m.feed || !r.merkle_branches?.length) continue;
      const t = rawUs(r);
      if (t === null) continue;
      const d = Math.abs(t - m.us);
      if (!best || d < best.d) best = { d, key: r.merkle_branches.join(",") };
    }
  }
  return best?.key ?? null;
}

// --- findings --------------------------------------------------------------------------------------------------------

export interface FindingLine { text: string; detail: string }

const n0 = (n: number) => Math.round(n).toLocaleString("en-US");
const many = (n: number, w: string) => `${n0(n)} ${w}${n === 1 ? "" : "s"}`;
const names = (xs: readonly string[], max = 6) => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`);

/**
 * The Findings card's lines: the block's stored findings, templates on another parent, and the digest's departures
 * from the heights before (modelled thresholds), each one line and one line of detail. Empty: the card is hidden.
 */
export function findingLines(d: Pick<HeightDigest, "height" | "block" | "parents" | "departures" | "baseline">): FindingLine[] {
  const nBefore = Math.max(0, d.baseline.to_height - d.baseline.from_height + 1);
  const before = `the ${nBefore} heights before`;
  const out: FindingLine[] = [];
  let fork = false;
  for (const dp of d.departures) {
    switch (dp.kind) {
      case "finding": {
        const f = d.block?.findings.find(x => x.key === dp.key);
        if (dp.key === "invalid_coinbase_no_merkle") {
          out.push({ text: "Invalid coinbase: empty templates over the subsidy, or coinbase outputs below 0 or above 21M BTC (per output or total)",
            detail: `${f?.pools?.length ? `${names(f.pools.map(p => `${p.pool} (${n0(p.templates)})`))}; ` : ""}observed, checked against the stored templates when the block arrived` });
        } else if (dp.key === "prev_hash_fork") {
          fork = true;
          out.push({ text: "Templates at this height on more than one parent", detail: `a stored finding; ${n0(dp.prev)} of ${before} had a finding` });
        } else {
          out.push({ text: `Stored finding: ${dp.key}`, detail: `${n0(dp.prev)} of ${before} had a finding` });
        }
        break;
      }
      case "empty_block":
        out.push({ text: "An empty block: no transactions besides its coinbase", detail: `${n0(dp.prev)} of ${before} were empty` });
        break;
      case "block_size":
        out.push(dp.what === "transactions"
          ? { text: `The block has ${many(dp.value, "transaction")}`, detail: `${n0(dp.min)} to ${n0(dp.max)} at ${before} (median ${n0(dp.median)})` }
          : { text: `The block is ${(dp.value / 1e6).toFixed(2)} MB`, detail: `${(dp.min / 1e6).toFixed(2)} to ${(dp.max / 1e6).toFixed(2)} MB at ${before}` });
        break;
      case "fork": {
        fork = true;
        const p = d.parents.find(x => x.hash === dp.parent);
        const on = dp.parent_kind === "stale" ? `a stale block${p?.pool ? ` mined by ${p.pool}` : ""}` : "a parent that is no block we know";
        out.push({ text: `${many(dp.feeds, "feed")} built on ${on}`,
          detail: `${p?.names.length ? `${names(p.names)}; ` : ""}${many(dp.templates, "template")} on …${(dp.parent ?? "").slice(-8) || "?"}, not on ${n0(d.height - 1)}; at ${n0(dp.prev)} of ${before}` });
        break;
      }
      case "feed_absent":
        out.push({ text: `No template from ${dp.feed}`, detail: `it sent templates at ${n0(dp.prev)} of ${before}; a gap in our collection looks the same` });
        break;
      case "feed_new":
        out.push({ text: `${dp.feed} sent templates, new here`, detail: `none at ${before}: newly collected, or back after a gap` });
        break;
      case "first_template_late":
        out.push({ text: `${dp.feed}'s first template came ${shortSpan(dp.value_ms)} after the earliest feed's`, detail: `at most ${shortSpan(dp.max_ms)} at ${before} (median ${shortSpan(dp.median_ms)})` });
        break;
      case "empty_long":
        out.push({ text: `${dp.feed} sent only empty templates for ${shortSpan(dp.value_ms)}`, detail: `at most ${shortSpan(dp.max_ms)} at ${before} (median ${shortSpan(dp.median_ms)})` });
        break;
      case "only_empty":
        out.push({ text: `${dp.feed} sent only empty templates (${n0(dp.templates)})`, detail: `it sent transaction sets at ${before}` });
        break;
      case "rate":
        out.push({ text: `${dp.feed} sent ${+dp.value.toFixed(2)} ${dp.what === "sets" ? "transaction sets" : "templates"} a minute`, detail: `${+dp.min.toFixed(2)} to ${+dp.max.toFixed(2)} at ${before} (median ${+dp.median.toFixed(2)})` });
        break;
      case "pair_new":
        out.push({ text: `${dp.feeds[0]} and ${dp.feeds[1]} received ${many(dp.shared, "identical transaction set")}`, detail: `none in common at the ${n0(dp.both)} heights before at which both sent sets; one height says nothing about a shared template provider` });
        break;
      case "pair_gone":
        out.push({ text: `${dp.feeds[0]} and ${dp.feeds[1]} received no identical transaction set`, detail: `they did at ${n0(dp.prev[0])} of the ${n0(dp.prev[1])} heights before at which both sent sets` });
        break;
      case "mid_height_change": {
        const shown = dp.values.map(v => (v === "" ? "(none)" : v)).join(" → ");
        const vals = dp.distinct > dp.values.length ? `${shown} (${n0(dp.distinct)} distinct)` : shown;
        const conn = dp.connections > 1 ? `; on ${many(dp.connections, "connection")}` : "";
        if (dp.what === "version") {
          out.push({ text: `${dp.feed} changed block version mid-height`, detail: `${vals} (observed, excluding BIP320 rolling bits${conn})` });
        } else if (dp.what === "payout") {
          out.push({ text: `${dp.feed} changed coinbase payout outputs mid-height`, detail: `${vals} (observed${conn})` });
        } else {
          out.push({ text: `${dp.feed} changed coinbase tag mid-height`, detail: `${vals} (observed${conn})` });
        }
        break;
      }
    }
  }
  // without the block at height - 1 the digest claims no fork, but templates on several parents are still a finding
  if (!fork && d.parents.length > 1) out.push({ text: `Templates on ${d.parents.length} parents`, detail: `${d.parents.map(p => `${many(p.feeds, "feed")} on ${p.hash ? `…${p.hash.slice(-8)}` : "?"}`).join(", ")}; no block at ${n0(d.height - 1)} to compare with` });
  return out;
}

/** Whether the height had templates on more than one parent (the page then shows its fork timeline). */
export function hasFork(d: Pick<HeightDigest, "block" | "parents">): boolean {
  return d.parents.length > 1 || !!d.block?.findings.some(f => f.key === "prev_hash_fork");
}

/** "320 ms", "41.2s", "7m 41s", "2h 5m": a span on the timeline's axis and in the header. */
export function compactSpan(ms: number): string {
  const a = Math.abs(ms), sign = ms < 0 ? "−" : "";
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  if (a < 60_000) return `${sign}${(a / 1000).toFixed(1)}s`;
  const s = Math.round(a / 1000);
  if (s < 3600) return `${sign}${Math.floor(s / 60)}m ${s % 60}s`;
  return `${sign}${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
