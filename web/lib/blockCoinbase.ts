/**
 * The mined block's own coinbase transaction on the redesigned Block page (#478): every field, the scriptSig byte map,
 * every output decoded, and what the coinbase claims in fees. The bytes are the block's, as stored (blocks.coinbase_tx,
 * witness stripped; /api/block-coinbase), so nothing here is masked: they are on chain. Built on the one coinbase parser
 * (utils/coinbaseParser.ts) and its decoders (utils/mergeMining.ts, utils/addressFromScript.ts). Pure and total: a
 * coinbase that doesn't parse gives what parsed, with the reason. Unit-tested in lib/__tests__/blockCoinbase.test.ts;
 * docs/methodology.md, "The Block page (redesigned)".
 *
 *   witness       the stored bytes are witness-stripped. A block with a witness commitment output must give its
 *                 coinbase exactly one 32-byte witness item (BIP141), so its full size is the stripped size + 36
 *                 (marker, flag, item count, item length, 32 bytes) and its wtxid is all zeros by definition; the
 *                 reserved value itself isn't stored. Without a commitment the coinbase has no witness.
 *   extranonce    where the extranonce sits isn't in the bytes: it is the layout of a template at the height whose
 *                 coinbase1 and coinbase2 frame the block's coinbase exactly (observed), else of a pool whose matched
 *                 template had the same layout (inferred).
 */
import { crypto as bcrypto } from "bitcoinjs-lib";
import { parseCoinbase, type ParsedCoinbase, type ScriptSegment } from "../utils/coinbaseParser";
import { decodeOpReturnScript, describeAuxPow, summarize, type AuxPowInfo, type DecodedOutput, type OpReturnDecoded } from "../utils/mergeMining";
import { addressFromScript } from "../utils/addressFromScript";
import { subsidyAt } from "./homeTable";

/** What a block's coinbase can be at most here (a real one is a few hundred bytes; bounded like the parser). */
export const MAX_BLOCK_COINBASE_BYTES = 100_000;
const HEX = /^(?:[0-9a-f]{2})+$/i;

export type ScriptType = "p2pkh" | "p2sh" | "p2wpkh" | "p2wsh" | "p2tr" | "witness" | "p2pk" | "multisig" | "op_return" | "nonstandard";

/** An output script's standard type, by its pattern (as addressFromScript recognises them). */
export function scriptType(s: Uint8Array): ScriptType {
  const n = s.length;
  if (n >= 1 && s[0] === 0x6a) return "op_return";
  if (n === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[2] === 0x14 && s[23] === 0x88 && s[24] === 0xac) return "p2pkh";
  if (n === 23 && s[0] === 0xa9 && s[1] === 0x14 && s[22] === 0x87) return "p2sh";
  if (n >= 4 && n <= 42 && s[1] === n - 2) {
    if (s[0] === 0x00 && n === 22) return "p2wpkh";
    if (s[0] === 0x00 && n === 34) return "p2wsh";
    if (s[0] === 0x51 && n === 34) return "p2tr";
    if (s[0] >= 0x51 && s[0] <= 0x60) return "witness";
  }
  if ((n === 35 && s[0] === 0x21 || n === 67 && s[0] === 0x41) && s[n - 1] === 0xac) return "p2pk";
  if (n >= 37 && s[n - 1] === 0xae && s[0] >= 0x51 && s[0] <= 0x60) return "multisig";
  return "nonstandard";
}

/** Where the extranonce sits, and whose template layout says so. */
export interface ExtranonceLayout {
  start: number;                 // byte offset of extranonce1 in the coinbase
  en1: number;                   // its length
  en2: number;                   // extranonce2's length
  pool: string;
  exact: boolean;                // the template's coinbase1 and coinbase2 frame the block's coinbase byte for byte
}

export interface LayoutTemplate { pool_name: string; coinbase1: string; coinbase2: string; extranonce1: string; extranonce2_length: number }

/**
 * The extranonce position from the height's templates: one whose coinbase1 is the coinbase's start and coinbase2 its
 * end, with room for exactly its extranonce between (any pool); else one of `layoutPools` (whose matched template had
 * the block's coinbase layout) whose lengths add up. null when none fits.
 */
export function extranonceLayout(hex: string, rows: readonly LayoutTemplate[], layoutPools: readonly string[] = []): ExtranonceLayout | null {
  const cb = hex.toLowerCase();
  let loose: ExtranonceLayout | null = null;
  for (const r of rows) {
    if (typeof r.coinbase1 !== "string" || typeof r.coinbase2 !== "string" || typeof r.extranonce1 !== "string") continue;
    const en2 = Number(r.extranonce2_length);
    if (!Number.isInteger(en2) || en2 < 0) continue;
    const c1 = r.coinbase1.length / 2, c2 = r.coinbase2.length / 2, e1 = r.extranonce1.length / 2;
    if (c1 + e1 + en2 + c2 !== cb.length / 2) continue;
    const at = { start: c1, en1: e1, en2, pool: r.pool_name };
    if (cb.startsWith(r.coinbase1.toLowerCase()) && cb.endsWith(r.coinbase2.toLowerCase())) return { ...at, exact: true };
    if (!loose && layoutPools.includes(r.pool_name)) loose = { ...at, exact: false };
  }
  return loose;
}

export interface CoinbaseOutput {
  index: number;
  sats: number;
  type: ScriptType;
  address: string | null;
  scriptHex: string;
  opReturn: OpReturnDecoded | null;
}

export interface BlockCoinbase {
  ok: boolean;
  error?: string;
  hex: string;
  txid: string | null;           // computed from the bytes (display order)
  txidMatches: boolean | null;   // equals the stored txid; null: none stored
  segwit: boolean;               // has a witness commitment output, so a witness (BIP141)
  strippedSize: number;
  size: number;                  // with the witness when segwit
  weight: number;
  vsize: number;
  version: number | null;
  locktime: number | null;
  sequence: number | null;
  nullPrevout: boolean;
  parsed: ParsedCoinbase;
  segments: ScriptSegment[];     // the scriptSig's, extranonce1 and extranonce2 split when the layout is known
  layout: ExtranonceLayout | null;
  height: number | null;         // BIP34, decoded
  auxpow: AuxPowInfo | null;
  mergeMining: string;           // "AuxPoW(16) RSK Core", "" without
  outputs: CoinbaseOutput[];
  totalSats: number;
  subsidySats: number;
  feesSats: number;              // what the coinbase claims: total - subsidy (can be negative: it claims less)
}

const dsha256 = (b: Uint8Array) => Uint8Array.from(bcrypto.hash256(b));

function bytesOf(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");

const WITNESS_EXTRA = 2 + 1 + 1 + 32;

/** The block's coinbase, decoded. `storedTxid`: the stored one (display hex) to check the bytes against. */
export function blockCoinbase(hexIn: string, height: number, layout: ExtranonceLayout | null = null, storedTxid: string | null = null, ntime?: number): BlockCoinbase {
  const hex = typeof hexIn === "string" ? hexIn.toLowerCase() : "";
  const valid = HEX.test(hex) && hex.length / 2 <= MAX_BLOCK_COINBASE_BYTES;
  const lay = valid && layout && layout.start + layout.en1 + layout.en2 <= hex.length / 2 ? layout : null;
  const en = lay ? { from: lay.start * 2, to: (lay.start + lay.en1 + lay.en2) * 2 } : { from: hex.length, to: hex.length };
  // the extranonce as one "extranonce1" part (real bytes, not zeros), split in two below
  const parsed = valid ? parseCoinbase(hex.slice(0, en.from), hex.slice(en.from, en.to), 0, hex.slice(en.to), { ntime })
    : parseCoinbase("", "", 0, "");
  const bytes = valid ? bytesOf(hex) : new Uint8Array();
  const segments: ScriptSegment[] = [];
  for (const sg of parsed.scriptSig?.segments ?? []) {
    if (sg.kind === "extranonce1" && lay && lay.en2 > 0) {
      const cut = Math.min(sg.end, Math.max(sg.start, lay.start + lay.en1));
      if (cut > sg.start) segments.push({ ...sg, end: cut });
      if (sg.end > cut) segments.push({ ...sg, kind: "extranonce2", start: cut });
    } else segments.push(sg);
  }
  const outputs: CoinbaseOutput[] = parsed.outputs.map(o => {
    const script = bytes.subarray(o.script.start, o.script.end);
    return {
      index: o.index, sats: o.value, type: scriptType(script), address: addressFromScript(script), scriptHex: toHex(script),
      opReturn: decodeOpReturnScript(script),
    };
  });
  const decoded: DecodedOutput[] = parsed.outputs.map((o, i) => ({ index: o.index, value: o.value, script: o.script, opReturn: outputs[i].opReturn }));
  const auxpow = parsed.scriptSig?.auxpow ? describeAuxPow(parsed.scriptSig.auxpow) : null;
  const segwit = outputs.some(o => o.opReturn?.id === "witness");
  const strippedSize = bytes.length;
  const size = segwit ? strippedSize + WITNESS_EXTRA : strippedSize;
  const weight = strippedSize * 3 + size;
  const txid = parsed.ok ? toHex(dsha256(bytes).reverse()) : null;
  const totalSats = outputs.reduce((s, o) => s + o.sats, 0);
  const subsidySats = subsidyAt(height);
  const prevout = parsed.fields.find(f => f.kind === "prevout");
  const nullPrevout = !!prevout && bytes.subarray(prevout.start, prevout.start + 32).every(b => b === 0)
    && toHex(bytes.subarray(prevout.start + 32, prevout.end)) === "ffffffff";
  return {
    ok: valid && parsed.ok, error: !valid ? (hex ? "not a coinbase (not hex, or too large)" : "no coinbase") : parsed.error,
    hex: valid ? hex : "", txid, txidMatches: txid && storedTxid ? txid === storedTxid.toLowerCase() : null,
    segwit, strippedSize, size, weight, vsize: Math.ceil(weight / 4),
    version: parsed.version ?? null, locktime: parsed.locktime ?? null, sequence: parsed.sequence ?? null, nullPrevout,
    parsed, segments, layout: lay, height: parsed.scriptSig?.height ?? null, auxpow,
    mergeMining: summarize(decoded, auxpow).label, outputs, totalSats, subsidySats, feesSats: totalSats - subsidySats,
  };
}

/** "6.25000000" from satoshis. */
export const btc8 = (sats: number) => `${sats < 0 ? "−" : ""}${(Math.abs(sats) / 1e8).toFixed(8)}`;

/** The leading printable text of an OP_RETURN's data, for one we don't decode ("" when there is none). */
export function leadingText(dataHex: string, max = 40): string {
  let s = "";
  for (let i = 0; i + 1 < dataHex.length && s.length < max; i += 2) {
    const c = parseInt(dataHex.slice(i, i + 2), 16);
    if (c < 0x20 || c > 0x7e) break;
    s += String.fromCharCode(c);
  }
  return s.length >= 3 ? s : "";
}
