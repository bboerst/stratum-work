/**
 * Identify the pool a template's coinbase pays or names, by the backend's rule (backend/template_sets.py
 * coinbase_payer + PoolIdentifier; backend/analytics/pool_identification.py). Pure, unit-tested in
 * lib/__tests__/coinbasePayer.test.ts; used server-side by lib/db/block-providers.ts so each matched template maps to
 * its own (feed, pool paid) node rather than the feed's epoch-largest node (#524).
 */
import { addressFromScript } from '../utils/addressFromScript';
import { parseCoinbase } from '../utils/coinbaseParser';

const MAX_EXTRANONCE2 = 16;          // backend/analytics/invalid_coinbase_no_merkle.py EXTRANONCE2_LENGTHS: 0..16
const NULL_PREVOUT = '00'.repeat(32) + 'ffffffff';
const UTF8 = new TextDecoder('utf-8', { fatal: false });

export interface PoolRule {
  id: number;
  name: string;
  addresses: readonly string[];
  tags: readonly string[];
  regexes?: readonly string[];
}

export interface CoinbasePayer {
  scriptSigHex: string;
  scriptSig: Uint8Array;
  addresses: string[];
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function parseStrict(cb1: string, en1: string, length: number, cb2: string): CoinbasePayer | null {
  const parsed = parseCoinbase(cb1, en1, length, cb2);
  if (!parsed.ok || parsed.outputs.length === 0 || !parsed.scriptSig) return null;
  const prevout = parsed.fields.find(f => f.kind === 'prevout');
  const rawHex = cb1 + en1 + '00'.repeat(length) + cb2;
  if (!prevout || rawHex.slice(prevout.start * 2, prevout.end * 2).toLowerCase() !== NULL_PREVOUT) return null;
  const raw = hexToBytes(rawHex);
  const sig = parsed.scriptSig;
  const scriptSig = raw.subarray(sig.start, sig.end);
  const scriptSigHex = rawHex.slice(sig.start * 2, sig.end * 2).toLowerCase();
  const addresses: string[] = [];
  for (const o of parsed.outputs) {
    const addr = addressFromScript(raw.subarray(o.script.start, o.script.end));
    if (addr !== null) addresses.push(addr);
  }
  return { scriptSigHex, scriptSig, addresses };
}

/**
 * Reassemble a template's coinbase and extract its scriptSig and output addresses, by the backend's strict parse +
 * unique extranonce2-length repair rule (0..16). Returns null if no length parses or more than one repair length does.
 */
export function reassembleCoinbasePayer(
  cb1: string, en1: string, storedEn2Len: number, cb2: string,
): CoinbasePayer | null {
  const stored = Number.isInteger(storedEn2Len) ? storedEn2Len : 0;
  const asStored = parseStrict(cb1, en1, stored, cb2);
  if (asStored !== null) return asStored;
  let repaired: CoinbasePayer | null = null;
  for (let n = 0; n <= MAX_EXTRANONCE2; n++) {
    if (n === stored) continue;
    const candidate = parseStrict(cb1, en1, n, cb2);
    if (candidate !== null) {
      if (repaired !== null) return null;          // ambiguous repair
      repaired = candidate;
    }
  }
  return repaired;
}

/**
 * Pool name identifier over `pools` (in pool id order, matching backend/integrations/store.py load_pools): tries output
 * addresses first (lowest pool index in list order that owns any output address), then scriptSig UTF-8 tags and
 * case-insensitive regexes in list order. Returns null when the coinbase fails to parse or matches no pool.
 */
export function createPoolIdentifier(
  pools: readonly PoolRule[],
): (cb1: string, en1: string, storedEn2Len: number, cb2: string) => string | null {
  // For each address, keep the earliest pool index in list order: min over a coinbase's addresses equals the first
  // pool in list order that owns any of them (exact match with backend/analytics/pool_identification.py).
  const addrBest = new Map<string, number>();
  const compiled = pools.map((p, idx) => {
    for (const a of p.addresses) {
      if (a && !addrBest.has(a)) addrBest.set(a, idx);
    }
    const tags = p.tags.filter(t => t.length > 0);
    const regexes: RegExp[] = [];
    for (const pat of p.regexes ?? []) {
      if (!pat) continue;
      try { regexes.push(new RegExp(pat, 'i')); } catch { /* ignore unsupported regex syntax */ }
    }
    return { name: p.name, tags, regexes };
  });

  const byAddrKey = new Map<string, string | null>();
  const bySig = new Map<string, string | null>();

  const identifyByAddress = (addresses: readonly string[]): string | null => {
    if (addresses.length === 0) return null;
    const key = addresses.join(',');
    const cached = byAddrKey.get(key);
    if (cached !== undefined) return cached;
    let best = Infinity;
    for (const a of addresses) {
      const idx = addrBest.get(a);
      if (idx !== undefined && idx < best) best = idx;
    }
    const found = best < compiled.length ? compiled[best].name : null;
    byAddrKey.set(key, found);
    return found;
  };

  const identifyByTag = (scriptSigHex: string, scriptSig: Uint8Array): string | null => {
    if (!scriptSigHex) return null;
    const cached = bySig.get(scriptSigHex);
    if (cached !== undefined) return cached;
    const text = UTF8.decode(scriptSig).replace(/\n/g, '');
    let found: string | null = null;
    if (text) {
      outer: for (const p of compiled) {
        for (const t of p.tags) {
          if (text.includes(t)) { found = p.name; break outer; }
        }
        for (const rx of p.regexes) {
          if (rx.test(text)) { found = p.name; break outer; }
        }
      }
    }
    bySig.set(scriptSigHex, found);
    return found;
  };

  return (cb1, en1, storedEn2Len, cb2) => {
    const payer = reassembleCoinbasePayer(cb1, en1, storedEn2Len, cb2);
    if (!payer) return null;
    const byAddr = identifyByAddress(payer.addresses);
    if (byAddr !== null) return byAddr;
    return identifyByTag(payer.scriptSigHex, payer.scriptSig);
  };
}
