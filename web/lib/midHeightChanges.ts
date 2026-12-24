/**
 * Rare mid-height template changes per feed (#460): coinbase tag, payout outputs, and block version changing within
 * one height on a single collector connection.
 *
 * A feed's templates at one height normally change only their transaction set (merkle branches), ntime, coinbase
 * output values (fees), OP_RETURN commitments (witness, merge-mining, OCB1), pushed scriptSig timestamps/nonces, and
 * extranonce bytes. Checking per connection (source_id) and deduplicating per feed avoids false positives when two
 * connections of the same feed hit regional endpoints with different steady tags (e.g. FRA vs IAD), while catching
 * genuine mid-height changes on any connection.
 *
 * Pure and self-contained: no database or server-only imports, unit-tested in lib/__tests__/midHeightChanges.test.ts.
 */
import { addressFromScript } from '../utils/addressFromScript';
import { coinbaseHex, MIN_TAG_LENGTH, parseCoinbase, type ParsedCoinbase } from '../utils/coinbaseParser';

/** BIP320 general-purpose version-rolling bits (bits 13..28): carry no consensus or soft-fork signaling meaning. */
export const BIP320_ROLLING_MASK = 0x1fffe000;

/** Maximum representative distinct values kept per finding so API responses and /llms/height/<h> stay compact. */
export const MAX_CHANGE_VALUES = 4;

const MAX_EXTRANONCE2_REPAIR = 16;   // matches lib/coinbasePayer.ts and backend/analytics/invalid_coinbase_no_merkle.py
const NULL_PREVOUT = '00'.repeat(32) + 'ffffffff';
const MAX_TAG_DISPLAY = 48;
const SKIP_TAG_KINDS = new Set(['height', 'auxpow', 'extranonce1', 'extranonce2', 'time']);
const WHAT_ORDER: Record<MidHeightChangeWhat, number> = { tag: 0, payout: 1, version: 2 };

export type MidHeightChangeWhat = 'tag' | 'payout' | 'version';

export interface MidHeightChange {
  feed: string;
  what: MidHeightChangeWhat;
  /** Representative distinct values seen on a single connection, in first-seen order (capped at MAX_CHANGE_VALUES). */
  values: string[];
  /** Total distinct values seen on that connection (>= values.length, always >= 2). */
  distinct: number;
  /** Number of this feed's connections that showed the change at this height (>= 1). */
  connections: number;
}

/** One distinct template row on a connection at a height, ordered by first receive time. */
export interface MidHeightTemplateRow {
  feed: string;
  source_id: number;
  version: number | string;
  coinbase1: string;
  coinbase2: string;
  extranonce1_len: number;
  extranonce2_length: number;
  ntime?: number | string | null;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Block header version with BIP320 general-purpose rolling bits (13..28) cleared; null if not a valid u32.
 * Numbers are treated as integer u32 values (as stored in Postgres); strings as hex (with optional 0x prefix). */
export function versionBase(raw: number | string): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^(?:0x)?[0-9a-f]{1,8}$/i.test(trimmed)) n = parseInt(trimmed.replace(/^0x/i, ''), 16);
    else return null;
  } else {
    return null;
  }
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
  return (n & ~BIP320_ROLLING_MASK) >>> 0;
}

function formatVersionHex(v: number): string {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

function parseNtime(raw: number | string | null | undefined): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (/^[0-9]+$/.test(t)) return Number(t);
    if (/^(?:0x)?[0-9a-f]{1,8}$/i.test(t)) return parseInt(t.replace(/^0x/i, ''), 16);
  }
  return undefined;
}

function parseStrict(
  cb1: string,
  en1: string,
  en2Len: number,
  cb2: string,
  ntime: number | undefined,
): { parsed: ParsedCoinbase; txHex: string } | null {
  const parsed = parseCoinbase(cb1, en1, en2Len, cb2, ntime !== undefined ? { ntime } : {});
  if (!parsed.ok || parsed.outputs.length === 0 || !parsed.scriptSig) return null;
  const txHex = coinbaseHex(cb1, en1, en2Len, cb2);
  if (!txHex) return null;
  const prevout = parsed.fields.find(f => f.kind === 'prevout');
  if (!prevout || txHex.slice(prevout.start * 2, prevout.end * 2).toLowerCase() !== NULL_PREVOUT) return null;
  return { parsed, txHex: txHex.toLowerCase() };
}

/**
 * Reassemble a template's coinbase with zero placeholder extranonce bytes of the stored lengths, falling back to a
 * unique extranonce2_length repair in 0..16 when the stored length fails (same rule as lib/coinbasePayer.ts).
 */
function reassemble(row: MidHeightTemplateRow): { parsed: ParsedCoinbase; txHex: string } | null {
  const en1Len = Number.isInteger(row.extranonce1_len) && row.extranonce1_len >= 0 && row.extranonce1_len <= 64
    ? row.extranonce1_len : 0;
  const en1 = '00'.repeat(en1Len);
  const stored = Number.isInteger(row.extranonce2_length) ? row.extranonce2_length : 0;
  const ntime = parseNtime(row.ntime);
  const asStored = parseStrict(row.coinbase1, en1, stored, row.coinbase2, ntime);
  if (asStored !== null) return asStored;
  let repaired: { parsed: ParsedCoinbase; txHex: string } | null = null;
  for (let n = 0; n <= MAX_EXTRANONCE2_REPAIR; n++) {
    if (n === stored) continue;
    const candidate = parseStrict(row.coinbase1, en1, n, row.coinbase2, ntime);
    if (candidate !== null) {
      if (repaired !== null) return null;   // ambiguous repair: skip rather than guess
      repaired = candidate;
    }
  }
  return repaired;
}

/** Sanitize a tag string for compact, safe single-line display in JSON, Markdown, and UI. */
function sanitizeTagDisplay(raw: string): string {
  const clean = raw
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > MAX_TAG_DISPLAY ? `${clean.slice(0, MAX_TAG_DISPLAY - 1)}…` : clean;
}

/**
 * Extract printable ASCII runs (>= MIN_TAG_LENGTH bytes) from a parsed coinbase's scriptSig, excluding structured
 * binary ranges (BIP34 height, AuxPoW commitment, extranonce1/2, pushed Unix time; plus push headers when the script
 * is cleanly push-only). Avoiding push-header breaks on non-push-only scripts prevents random binary bytes before a
 * tag (such as 0x05/0x06) from being misread as push opcodes that eat into the tag.
 */
export function extractScriptSigTag(parsed: ParsedCoinbase, txHex: string): string {
  const sig = parsed.scriptSig;
  if (!sig) return '';
  const n = sig.end - sig.start;
  if (n <= 0) return '';
  const skip = new Uint8Array(n);
  for (const seg of sig.segments) {
    if (SKIP_TAG_KINDS.has(seg.kind) || (sig.pushOnly && seg.kind === 'push')) {
      for (let i = seg.start; i < seg.end; i++) skip[i - sig.start] = 1;
    }
  }
  const runs: string[] = [];
  let cur = '';
  for (let i = 0; i < n; i++) {
    if (!skip[i]) {
      const byte = parseInt(txHex.slice((sig.start + i) * 2, (sig.start + i) * 2 + 2), 16);
      if (byte >= 0x20 && byte <= 0x7e) {
        cur += String.fromCharCode(byte);
        continue;
      }
    }
    if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
    cur = '';
  }
  if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
  return runs.filter(Boolean).join(' ').slice(0, 120);
}

/**
 * Normalize a coinbase tag for mid-height comparison: lowercase, fold digit runs (job counters, server IDs) to '#',
 * collapse whitespace, and strip leading/trailing non-letter edges (accidental printable punctuation/counters glued
 * to the tag). Keeps the non-stripped form when fewer than 3 ASCII letters remain so purely numeric/redacted tags stay
 * non-empty.
 */
export function normalizeCoinbaseTag(raw: string): string {
  const base = raw.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  if (!base) return '';
  const stripped = base.replace(/^[^a-z]+/, '').replace(/[^a-z]+$/, '');
  return stripped.length >= 3 ? stripped : base;
}

/**
 * Whether two normalized tags belong to the same base tag family (differing only in accidental adjacent printable
 * binary bytes, a spurious printable run later in the scriptSig, or short trailing/leading noise beside a '/'
 * delimiter). Distinct tags like "mined by poola" vs "mined by poolb", "/poola/" vs "/poolb/", or "" vs "/poola/"
 * return false.
 */
export function sameTagFamily(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length >= 4 && (long.startsWith(short) || long.endsWith(short))) return true;
  let pref = 0;
  while (pref < short.length && short[pref] === long[pref]) pref++;
  const slash = short.lastIndexOf('/', pref - 1);
  if (slash >= 4 && short.length - (slash + 1) <= 3 && long.length - (slash + 1) <= 3) return true;
  let suf = 0;
  while (suf < short.length && short[short.length - 1 - suf] === long[long.length - 1 - suf]) suf++;
  const sufStart = short.length - suf;
  const sufSlash = short.indexOf('/', sufStart);
  if (sufSlash >= 0 && short.length - (sufSlash + 1) >= 4 && sufSlash <= 3 && long.length - (short.length - sufSlash) <= 3) {
    return true;
  }
  return false;
}

/** Cluster normalized tags into connected components under sameTagFamily, in first-seen order. */
function clusterTags(items: readonly { norm: string; raw: string }[]): string[] {
  const uniq: { norm: string; raw: string }[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (!seen.has(it.norm)) {
      seen.add(it.norm);
      uniq.push(it);
    }
  }
  if (uniq.length <= 1) return uniq.map(u => sanitizeTagDisplay(u.raw));
  const parent = uniq.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (i: number, j: number) => {
    const ri = find(i), rj = find(j);
    if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);   // keep earliest index as root
  };
  for (let i = 0; i < uniq.length; i++) {
    for (let j = i + 1; j < uniq.length; j++) {
      if (sameTagFamily(uniq[i].norm, uniq[j].norm)) union(i, j);
    }
  }
  const groups = new Map<number, { norm: string; raw: string }[]>();
  for (let i = 0; i < uniq.length; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = []));
    g.push(uniq[i]);
  }
  // Ordered by earliest cluster root; pick the shortest raw tag in each cluster so trailing junk drops off.
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, g]) => sanitizeTagDisplay(g.reduce((best, cur) => (cur.raw.length < best.raw.length ? cur : best)).raw));
}

function shortAddr(s: string): string {
  return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s;
}

function shortScript(hex: string): string {
  return hex.length > 16 ? `script:${hex.slice(0, 8)}…${hex.slice(-6)}` : `script:${hex}`;
}

export interface PayoutSummary {
  /** Exact comparison key over all non-OP_RETURN output scripts (extranonce bytes masked). */
  key: string;
  /** Individual non-OP_RETURN output labels (full address or script:hex), in output order. */
  items: string[];
}

/**
 * Extract the non-OP_RETURN payout output scripts from a parsed coinbase (ignoring output values and OP_RETURN
 * commitments, and masking any extranonce bytes that fall inside an output script).
 */
export function extractPayoutSummary(parsed: ParsedCoinbase, txHex: string): PayoutSummary {
  const enStart = parsed.extranonce1.start;
  const enEnd = parsed.extranonce2.end;
  const keys: string[] = [];
  const items: string[] = [];
  for (const o of parsed.outputs) {
    const rawScript = txHex.slice(o.script.start * 2, o.script.end * 2);
    if (rawScript.startsWith('6a')) continue;   // OP_RETURN (witness commitment, merge-mining, OCB1, ...)
    const overlapsEn = enEnd > enStart && o.script.start < enEnd && enStart < o.script.end;
    if (overlapsEn) {
      const from = Math.max(o.script.start, enStart);
      const to = Math.min(o.script.end, enEnd);
      const masked =
        txHex.slice(o.script.start * 2, from * 2) +
        '..'.repeat(to - from) +
        txHex.slice(to * 2, o.script.end * 2);
      keys.push(masked);
      items.push(shortScript(masked));
      continue;
    }
    keys.push(rawScript);
    const addr = rawScript.length > 0 && rawScript.length % 2 === 0 ? addressFromScript(hexToBytes(rawScript)) : null;
    items.push(addr ?? shortScript(rawScript));
  }
  return { key: keys.join(','), items };
}

function formatPayoutItems(items: readonly string[], startIdx = 0): string {
  if (items.length === 0) return '(no payout output)';
  const fmt = (x: string) => (x.startsWith('script:') ? x : shortAddr(x));
  if (startIdx > 0 && startIdx < items.length) {
    return `${fmt(items[0])}, … #${startIdx + 1}:${fmt(items[startIdx])}${items.length > startIdx + 1 ? ` (+${items.length - startIdx - 1})` : ''}`;
  }
  const head = items.slice(0, 2).map(fmt).join(', ');
  return items.length > 2 ? `${head} (+${items.length - 2})` : head;
}

/** Format distinct payout summaries concisely while guaranteeing distinct keys don't collapse to identical labels. */
function formatPayoutValues(summaries: readonly PayoutSummary[]): string[] {
  const shown = summaries.slice(0, MAX_CHANGE_VALUES);
  const basic = shown.map(s => formatPayoutItems(s.items));
  if (new Set(basic).size === basic.length) return basic;
  // Find the first output index where the payout sets diverge so multi-output changes show the changed output.
  const maxLen = Math.max(...shown.map(s => s.items.length));
  let diffIdx = -1;
  for (let i = 0; i < maxLen; i++) {
    const vals = new Set(shown.map(s => s.items[i] ?? ''));
    if (vals.size > 1) { diffIdx = i; break; }
  }
  if (diffIdx >= 2) {
    const detailed = shown.map(s => (diffIdx < s.items.length ? formatPayoutItems(s.items, diffIdx) : `${formatPayoutItems(s.items)} (${s.items.length} outputs)`));
    if (new Set(detailed).size === detailed.length) return detailed;
  }
  // Fallback when labels still collide (e.g. two addresses sharing prefix+suffix): label with output count or full text.
  const used = new Set<string>();
  return shown.map((s, i) => {
    const candidate = basic[i];
    if (!used.has(candidate)) { used.add(candidate); return candidate; }
    const alt = s.items.length === 1 ? s.items[0] : `${candidate} [#${i + 1}]`;
    used.add(alt);
    return alt;
  });
}

export interface DetectOptions {
  /** Optional COINBASE_REDACT hook applied to coinbase1/coinbase2 hex per feed before tag extraction. */
  redact?: (feed: string, hex: string) => string;
}

/**
 * Detect rare mid-height changes (coinbase tag, payout outputs, block version) from a height's template rows.
 * Rows should be ordered chronologically by receive time per connection. Changes are detected within each connection
 * (source_id) and deduplicated per (feed, what).
 */
export function detectMidHeightChanges(
  rows: readonly MidHeightTemplateRow[],
  options: DetectOptions = {},
): MidHeightChange[] {
  interface ConnState {
    feed: string;
    sourceId: number;
    versions: number[];
    versionSet: Set<number>;
    tags: { norm: string; raw: string }[];
    payouts: PayoutSummary[];
    payoutSet: Set<string>;
  }

  const conns = new Map<string, ConnState>();
  const connOrder: ConnState[] = [];

  for (const row of rows) {
    if (!row.feed) continue;
    const ck = `${row.feed}\0${row.source_id}`;
    let st = conns.get(ck);
    if (!st) {
      st = { feed: row.feed, sourceId: row.source_id, versions: [], versionSet: new Set(), tags: [], payouts: [], payoutSet: new Set() };
      conns.set(ck, st);
      connOrder.push(st);
    }

    const vBase = versionBase(row.version);
    if (vBase !== null && !st.versionSet.has(vBase)) {
      st.versionSet.add(vBase);
      st.versions.push(vBase);
    }

    const cb1 = options.redact ? options.redact(row.feed, row.coinbase1) : row.coinbase1;
    const cb2 = options.redact ? options.redact(row.feed, row.coinbase2) : row.coinbase2;
    const parsed = reassemble({ ...row, coinbase1: cb1, coinbase2: cb2 });
    if (!parsed) continue;

    const rawTag = extractScriptSigTag(parsed.parsed, parsed.txHex);
    st.tags.push({ norm: normalizeCoinbaseTag(rawTag), raw: rawTag });

    const payout = extractPayoutSummary(parsed.parsed, parsed.txHex);
    if (!st.payoutSet.has(payout.key)) {
      st.payoutSet.add(payout.key);
      st.payouts.push(payout);
    }
  }

  // Deduplicate per (feed, what): keep the first changing connection's representative values and count connections.
  const byFeedWhat = new Map<string, MidHeightChange>();
  const record = (feed: string, what: MidHeightChangeWhat, values: string[], distinct: number) => {
    const k = `${feed}\0${what}`;
    const cur = byFeedWhat.get(k);
    if (cur) {
      cur.connections++;
    } else {
      byFeedWhat.set(k, { feed, what, values: values.slice(0, MAX_CHANGE_VALUES), distinct, connections: 1 });
    }
  };

  for (const st of connOrder) {
    const clusters = clusterTags(st.tags);
    if (clusters.length > 1) {
      record(st.feed, 'tag', clusters, clusters.length);
    }
    if (st.payouts.length > 1) {
      record(st.feed, 'payout', formatPayoutValues(st.payouts), st.payouts.length);
    }
    if (st.versions.length > 1) {
      record(st.feed, 'version', st.versions.map(formatVersionHex), st.versions.length);
    }
  }

  return [...byFeedWhat.values()].sort(
    (a, b) => (a.feed < b.feed ? -1 : a.feed > b.feed ? 1 : WHAT_ORDER[a.what] - WHAT_ORDER[b.what]),
  );
}
