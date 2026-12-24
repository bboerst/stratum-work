/**
 * Rare mid-height template changes per feed (#460): coinbase tag, payout outputs, and block version changing within
 * one height on a single collector connection.
 *
 * A feed's templates at one height normally change only their transaction set (merkle branches), ntime, coinbase
 * output values (fees), OP_RETURN commitments (witness, merge-mining, OCB1), pushed scriptSig timestamps/nonces, and
 * extranonce bytes. Checking per connection (source_id) and deduplicating per feed avoids false positives when two
 * connections of the same feed hit regional endpoints with different steady tags, while catching genuine mid-height
 * changes on any connection.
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
const SPLIT_TAG_KINDS = new Set(['height', 'extranonce1', 'extranonce2', 'time']);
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

const isPrintable = (b: number) => b >= 0x20 && b <= 0x7e;
const isLetter = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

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

interface PoolChunk {
  bytes: number[];
  /** Indices in `bytes` where an AuxPoW commitment sat: text runs never bridge across it, while binary offsets
   *  after AuxPoW still align with empty templates on the same connection that omit AuxPoW. */
  breaks: Set<number>;
}

/**
 * Extract the pool-written scriptSig byte chunks outside structured fields: split at BIP34 height, pushed time,
 * extranonce1/2, and push headers in cleanly push-only scripts; mark AuxPoW boundaries as text-run breaks without
 * splitting the chunk so binary nonces after AuxPoW still align with templates that omit AuxPoW.
 */
function extractPoolChunks(parsed: ParsedCoinbase, txHex: string): PoolChunk[] {
  const sig = parsed.scriptSig;
  if (!sig) return [];
  const n = sig.end - sig.start;
  if (n <= 0) return [];
  const action = new Uint8Array(n);   // 0 = keep, 1 = split, 2 = auxpow break
  for (const seg of sig.segments) {
    if (SPLIT_TAG_KINDS.has(seg.kind) || (sig.pushOnly && seg.kind === 'push')) {
      for (let i = seg.start; i < seg.end; i++) action[i - sig.start] = 1;
    } else if (seg.kind === 'auxpow') {
      for (let i = seg.start; i < seg.end; i++) action[i - sig.start] = 2;
    }
  }
  const chunks: PoolChunk[] = [];
  let bytes: number[] = [];
  let breaks = new Set<number>();
  let sawAux = false;
  for (let i = 0; i < n; i++) {
    if (action[i] === 0) {
      if (sawAux && bytes.length > 0) breaks.add(bytes.length);
      sawAux = false;
      bytes.push(parseInt(txHex.slice((sig.start + i) * 2, (sig.start + i) * 2 + 2), 16));
    } else if (action[i] === 2) {
      sawAux = true;
    } else if (action[i] === 1 && bytes.length > 0) {
      chunks.push({ bytes, breaks });
      bytes = [];
      breaks = new Set<number>();
      sawAux = false;
    }
  }
  if (bytes.length > 0) chunks.push({ bytes, breaks });
  return chunks;
}

/**
 * First printable run (>= MIN_TAG_LENGTH bytes) containing ASCII letters, anchored at its first letter (so leading
 * accidental punctuation/spaces align with the same tag without them). Returns null when no such run exists.
 */
function firstRunAnchor({ bytes, breaks }: PoolChunk): { start: number; anchor: string } | null {
  let runStart = -1;
  let letterStart = -1;
  let norm = '';
  for (let i = 0; i <= bytes.length; i++) {
    const isBreak = i === bytes.length || breaks.has(i) || !isPrintable(bytes[i]);
    if (!isBreak) {
      if (runStart < 0) { runStart = i; letterStart = -1; norm = ''; }
      if (letterStart < 0 && isLetter(bytes[i])) letterStart = i;
      if (letterStart >= 0 && norm.length < 5) {
        const ch = String.fromCharCode(bytes[i]).toLowerCase();
        norm += ch >= '0' && ch <= '9' ? '#' : ch;
      }
    } else {
      if (runStart >= 0 && i - runStart >= MIN_TAG_LENGTH && letterStart >= 0 && norm.length >= 4) {
        return { start: letterStart, anchor: norm };
      }
      runStart = -1;
      letterStart = -1;
      norm = '';
      if (i < bytes.length && breaks.has(i) && isPrintable(bytes[i])) {
        runStart = i;
        if (isLetter(bytes[i])) {
          letterStart = i;
          norm = String.fromCharCode(bytes[i]).toLowerCase();
        }
      }
    }
  }
  return null;
}

/**
 * Extract printable ASCII runs (>= MIN_TAG_LENGTH bytes) from one parsed coinbase's scriptSig, outside structured
 * binary ranges (BIP34 height, AuxPoW commitment, extranonce1/2, pushed Unix time; plus push headers when push-only).
 */
export function extractScriptSigTag(parsed: ParsedCoinbase, txHex: string): string {
  const chunks = extractPoolChunks(parsed, txHex);
  const runs: string[] = [];
  for (const ch of chunks) {
    let cur = '';
    for (let i = 0; i < ch.bytes.length; i++) {
      if (ch.breaks.has(i)) {
        if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
        cur = '';
      }
      if (isPrintable(ch.bytes[i])) {
        cur += String.fromCharCode(ch.bytes[i]);
      } else {
        if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
        cur = '';
      }
    }
    if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
  }
  return runs.filter(Boolean).join(' ').slice(0, 120);
}

/**
 * Normalize a coinbase tag for mid-height comparison: lowercase, fold digit runs (job counters, server IDs) to '#',
 * collapse whitespace, and strip leading/trailing non-letter punctuation/counters. Letters are never stripped, so
 * distinct alphabetic tags, regional suffixes, domains, or letter changes always remain distinct.
 */
export function normalizeCoinbaseTag(raw: string): string {
  const base = raw.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  if (!base) return '';
  const stripped = base.replace(/^[^a-z]+/, '').replace(/[^a-z]+$/, '');
  return stripped.length >= 3 ? stripped : base;
}

function subchunkEnd(ch: PoolChunk, start: number): number {
  let end = ch.bytes.length;
  for (const br of ch.breaks) {
    if (br > start && br < end) end = br;
  }
  return end;
}

/**
 * Extract tags across all templates on one connection, masking byte offsets proven to be binary fields by peer
 * templates on the same connection that share the same anchored tag layout and carry varying binary bytes at that
 * exact relative offset.
 *
 * This suppresses random binary nonce bytes (e.g. 4-byte trailing nonces) and 2-byte little-endian binary server IDs
 * (`XX 00` followed by a live ticking binary trailer) that occasionally fall in printable ASCII (0x20..0x7e) right
 * next to a pool's tag, without collapsing real single-connection text switches (e.g. "PoolA/east" vs "PoolA/west",
 * "/PoolX/g" vs "/PoolX/s", "Mined by PoolA" vs "Mined by PoolAB", "slush" vs "slushpool", "PoolZ" vs "PoolZ.com"),
 * even when tag length and binary trailer length trade off to the same total length.
 */
function extractConnectionTags(connChunkLists: readonly PoolChunk[][]): string[] {
  interface ChunkInfo {
    ch: PoolChunk;
    run: { start: number; anchor: string } | null;
    subEnd: number;
    tailLen: number;
    key: string;
  }

  const chunkInfos: ChunkInfo[][] = connChunkLists.map(chunks =>
    chunks.map(ch => {
      const run = firstRunAnchor(ch);
      const subEnd = run ? subchunkEnd(ch, run.start) : ch.bytes.length;
      const tailLen = run ? ch.bytes.length - run.start : 0;
      return { ch, run, subEnd, tailLen, key: run ? `${run.anchor}:${tailLen}` : '' };
    }),
  );

  // Pass 1: group by exact geometry (anchor, remaining chunk bytes from anchor start; AuxPoW is already excised).
  const buckets = new Map<string, ChunkInfo[]>();
  for (const list of chunkInfos) {
    for (const info of list) {
      if (!info.run) continue;
      let arr = buckets.get(info.key);
      if (!arr) buckets.set(info.key, (arr = []));
      arr.push(info);
    }
  }

  // Merge +1 trailing-0x01 empty-block flag chunks into their (anchor, tailLen - 1) bucket ONLY when the shorter
  // bucket already has both the exact same printable byte and a non-printable peer at the same relative offset.
  for (const list of chunkInfos) {
    for (const info of list) {
      if (!info.run) continue;
      if (info.subEnd <= info.run.start || info.ch.bytes[info.subEnd - 1] !== 0x01) continue;
      const shortKey = `${info.run.anchor}:${info.tailLen - 1}`;
      const shortBucket = buckets.get(shortKey);
      if (!shortBucket || shortBucket.length < 2) continue;
      let matchesMixed = false;
      const maxD = info.subEnd - 1 - info.run.start;
      for (let d = 0; d < maxD; d++) {
        const bInfo = info.ch.bytes[info.run.start + d];
        if (!isPrintable(bInfo)) continue;
        let sawSameP = false;
        let sawNp = false;
        for (const peer of shortBucket) {
          const idx = peer.run!.start + d;
          if (idx >= peer.subEnd) continue;
          const b = peer.ch.bytes[idx];
          if (b === bInfo) sawSameP = true;
          else if (!isPrintable(b)) sawNp = true;
        }
        if (sawSameP && sawNp) { matchesMixed = true; break; }
      }
      if (matchesMixed) {
        info.key = shortKey;
        shortBucket.push(info);
      }
    }
  }

  // Pass 2: determine proven binary offsets (relative to run.start) within each bucket.
  const bucketMasks = new Map<string, { masked: Set<number>; varying: Set<number> }>();
  for (const [key, items] of buckets) {
    if (items.length < 2) continue;
    interface OffsetStat {
      pVals: Set<number>;
      npVals: Set<number>;
      allNextZero: boolean;
      count: number;
    }
    const stats = new Map<number, OffsetStat>();
    let maxSubD = 0;
    for (const it of items) {
      const start = it.run!.start;
      maxSubD = Math.max(maxSubD, it.subEnd - start);
      for (let i = 0; i < it.ch.bytes.length; i++) {
        const d = i - start;
        let st = stats.get(d);
        if (!st) stats.set(d, (st = { pVals: new Set(), npVals: new Set(), allNextZero: true, count: 0 }));
        st.count++;
        const b = it.ch.bytes[i];
        if (isPrintable(b)) st.pVals.add(b);
        else st.npVals.add(b);
        if (i + 1 >= it.subEnd || it.ch.bytes[i + 1] !== 0x00) st.allNextZero = false;
      }
    }

    const masked = new Set<number>();
    const varying = new Set<number>();
    for (const [d, st] of stats) {
      const total = st.pVals.size + st.npVals.size;
      if (total >= 3) varying.add(d);
      if (st.npVals.size === 0 || st.pVals.size === 0) continue;
      // Rule 1: varying binary byte (>= 1 non-printable value and >= 3 distinct byte values across templates).
      if (total >= 3) {
        masked.add(d);
        continue;
      }
      // Rule 2: 2-value little-endian uint16 header (non-zero non-printable byte, every peer has 0x00 at d + 1,
      // and at least one later offset in the same subchunk varies across >= 3 distinct byte values).
      if (d >= 0 && st.allNextZero && st.count >= 3 && [...st.npVals].some(b => b !== 0x00)) {
        let hasLiveTail = false;
        for (let k = d + 2; k < maxSubD; k++) {
          const tail = stats.get(k);
          if (tail && tail.pVals.size + tail.npVals.size >= 3) { hasLiveTail = true; break; }
        }
        if (hasLiveTail) masked.add(d);
      }
    }
    if (masked.size > 0) bucketMasks.set(key, { masked, varying });
  }

  // Pass 3: extract distinct normalized tags in first-seen order; keep the shortest raw display string per key.
  const distinct = new Map<string, string>();
  for (const list of chunkInfos) {
    const runs: string[] = [];
    for (const { ch, run, subEnd, key } of list) {
      const maskInfo = run ? bucketMasks.get(key) : null;
      const bytes = ch.bytes;
      const isMasked = new Uint8Array(bytes.length);
      if (run && maskInfo) {
        for (let i = 0; i < bytes.length; i++) {
          if (isPrintable(bytes[i]) && maskInfo.masked.has(i - run.start)) isMasked[i] = 1;
        }
        // Protect multi-character printable suffixes (e.g. "slushpool", "PoolZ.com", "PoolA/east" when tag length
        // trades off against binary trailer length) from being swallowed by binary masking:
        // unmask a masked suffix of length >= 2 inside a printable run if any byte is non-varying, or if it is a
        // letter-bearing suffix followed by binary trailer bytes (glued to a letter, or >= 3 letters before >= 4B).
        let i = 0;
        while (i < bytes.length) {
          if (!isPrintable(bytes[i])) { i++; continue; }
          let end = i;
          while (end < bytes.length && !ch.breaks.has(end) && isPrintable(bytes[end])) end++;
          let firstM = -1;
          for (let j = i; j < end; j++) { if (isMasked[j]) { firstM = j; break; } }
          if (firstM > i && end - firstM >= 2) {
            let allVaryingOrMasked = true;
            let letters = 0;
            for (let j = firstM; j < end; j++) {
              if (!isMasked[j] && !maskInfo.varying.has(j - run.start)) allVaryingOrMasked = false;
              if (isLetter(bytes[j])) letters++;
            }
            const gluedToLetter = isLetter(bytes[firstM - 1]);
            const trailingBytes = subEnd - end;
            if (
              !allVaryingOrMasked ||
              (gluedToLetter && letters >= 2 && trailingBytes > 0) ||
              (letters >= 3 && trailingBytes >= 4)
            ) {
              for (let j = firstM; j < end; j++) isMasked[j] = 0;
            }
          }
          i = end === i ? i + 1 : end;
        }
      }
      let cur = '';
      for (let i = 0; i < bytes.length; i++) {
        if (ch.breaks.has(i)) {
          if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
          cur = '';
        }
        if (!isMasked[i] && isPrintable(bytes[i])) {
          cur += String.fromCharCode(bytes[i]);
        } else {
          if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
          cur = '';
        }
      }
      if (cur.length >= MIN_TAG_LENGTH) runs.push(cur.trim());
    }
    const raw = runs.filter(Boolean).join(' ').slice(0, 120);
    const norm = normalizeCoinbaseTag(raw);
    const display = sanitizeTagDisplay(raw);
    const prev = distinct.get(norm);
    if (prev === undefined || display.length < prev.length) {
      distinct.set(norm, display);
    }
  }
  return [...distinct.values()];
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
    tagChunks: PoolChunk[][];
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
      st = { feed: row.feed, sourceId: row.source_id, versions: [], versionSet: new Set(), tagChunks: [], payouts: [], payoutSet: new Set() };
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

    st.tagChunks.push(extractPoolChunks(parsed.parsed, parsed.txHex));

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
    const tags = extractConnectionTags(st.tagChunks);
    if (tags.length > 1) {
      record(st.feed, 'tag', tags, tags.length);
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
