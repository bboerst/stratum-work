/**
 * lib/blockCoinbase.ts: a mined block's coinbase decoded (ids, sizes with the witness the commitment implies, the
 * scriptSig with its extranonce split, outputs typed and OP_RETURNs decoded, subsidy and fees), and where its
 * extranonce sits from the height's templates. Synthetic coinbases built byte by byte, so every expected value is known.
 */
import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { blockCoinbase, btc8, extranonceLayout, leadingText, scriptType } from '../blockCoinbase';

const H = 980_300;
const le = (n: number, bytes: number) => Array.from({ length: bytes }, (_, i) => ((n / 256 ** i) & 0xff).toString(16).padStart(2, '0')).join('');
const push = (hex: string) => (hex.length / 2).toString(16).padStart(2, '0') + hex;
const ascii = (t: string) => Buffer.from(t, 'latin1').toString('hex');
const out = (sats: number, script: string) => le(sats, 8) + push(script);

const P2WPKH = '0014' + '11'.repeat(20);
const P2PKH = '76a914' + '22'.repeat(20) + '88ac';
const COMMITMENT = '6a24aa21a9ed' + '33'.repeat(32);
const RSK = '6a29' + ascii('RSKBLOCK:') + '44'.repeat(32);
const UNKNOWN = '6a0c' + ascii('hello') + '00ff00ff00ff00';
const AUX = 'fabe6d6d' + '55'.repeat(32) + le(16, 4) + le(7, 4);

const EN1 = 'a1b2c3d4', EN2 = '0102030405060708';
const SIG_HEAD = '03' + le(H, 3) + push(ascii('/Pool A/')) + push(AUX);
const SCRIPT_SIG = SIG_HEAD + '0c' + EN1 + EN2;                       // the extranonce as one 12-byte push
const COINBASE1 = '02000000' + '01' + '00'.repeat(32) + 'ffffffff' + push(SCRIPT_SIG).slice(0, 2) + SIG_HEAD + '0c';
const COINBASE2 = 'ffffffff' + '05' + out(312_500_000 + 1_234_567, P2WPKH) + out(1000, P2PKH) + out(0, COMMITMENT) + out(0, RSK) + out(0, UNKNOWN) + '00000000';
const HEX = COINBASE1 + EN1 + EN2 + COINBASE2;
const TXID = Buffer.from(createHash('sha256').update(createHash('sha256').update(Buffer.from(HEX, 'hex')).digest()).digest()).reverse().toString('hex');

const row = (pool: string, cb1: string, cb2: string, en1 = 'ffffffff', en2 = 8) =>
  ({ pool_name: pool, coinbase1: cb1, coinbase2: cb2, extranonce1: en1, extranonce2_length: en2 });

describe('extranonceLayout', () => {
  it('an exact frame from any pool wins; masked extranonce1 bytes are fine (same length)', () => {
    const rows = [row('Other', '00'.repeat(COINBASE1.length / 2), '00'.repeat(COINBASE2.length / 2)), row('Pool A', COINBASE1, COINBASE2)];
    expect(extranonceLayout(HEX, rows, ['Other'])).toEqual({ start: COINBASE1.length / 2, en1: 4, en2: 8, pool: 'Pool A', exact: true });
  });
  it('else the layout of a pool whose matched template had the same layout', () => {
    const rows = [row('Other', '00'.repeat(COINBASE1.length / 2), '00'.repeat(COINBASE2.length / 2))];
    expect(extranonceLayout(HEX, rows, ['Other'])).toMatchObject({ pool: 'Other', exact: false });
    expect(extranonceLayout(HEX, rows, [])).toBeNull();
  });
  it('lengths must add up', () => {
    expect(extranonceLayout(HEX, [row('Pool A', COINBASE1, COINBASE2, 'ff', 8)], ['Pool A'])).toBeNull();
  });
});

describe('blockCoinbase', () => {
  const layout = extranonceLayout(HEX, [row('Pool A', COINBASE1, COINBASE2)]);
  const cb = blockCoinbase(HEX, H, layout, TXID, 1_765_000_000);

  it('ids, sizes, the input', () => {
    expect(cb.ok).toBe(true);
    expect(cb.txid).toBe(TXID);
    expect(cb.txidMatches).toBe(true);
    expect(blockCoinbase(HEX, H, null, 'ab'.repeat(32)).txidMatches).toBe(false);
    expect(cb.segwit).toBe(true);
    const stripped = HEX.length / 2;
    expect(cb.strippedSize).toBe(stripped);
    expect(cb.size).toBe(stripped + 36);
    expect(cb.weight).toBe(stripped * 3 + stripped + 36);
    expect(cb.vsize).toBe(Math.ceil(cb.weight / 4));
    expect(cb).toMatchObject({ version: 2, locktime: 0, sequence: 0xffffffff, nullPrevout: true, height: H });
  });

  it('the scriptSig: height, tag, AuxPoW, and the extranonce split into its two parts with real bytes', () => {
    const kinds = cb.segments.map(s => s.kind);
    expect(kinds).toContain('height');
    expect(kinds).toContain('tag');
    expect(kinds).toContain('auxpow');
    const e1 = cb.segments.find(s => s.kind === 'extranonce1')!, e2 = cb.segments.find(s => s.kind === 'extranonce2')!;
    expect(cb.hex.slice(e1.start * 2, e1.end * 2)).toBe(EN1);
    expect(cb.hex.slice(e2.start * 2, e2.end * 2)).toBe(EN2);
    expect(cb.auxpow).toMatchObject({ root: '55'.repeat(32), merkleSize: 16, nonce: 7 });
    expect(cb.mergeMining).toBe('AuxPoW(16) RSK');
  });

  it('without a layout nothing is called extranonce', () => {
    const bare = blockCoinbase(HEX, H);
    expect(bare.segments.some(s => s.kind === 'extranonce1' || s.kind === 'extranonce2')).toBe(false);
    expect(bare.layout).toBeNull();
  });

  it('outputs: types, addresses, OP_RETURNs decoded', () => {
    expect(cb.outputs.map(o => o.type)).toEqual(['p2wpkh', 'p2pkh', 'op_return', 'op_return', 'op_return']);
    expect(cb.outputs[0].address).toMatch(/^bc1q/);
    expect(cb.outputs[1].address).toMatch(/^1/);
    expect(cb.outputs.map(o => o.opReturn?.id ?? null)).toEqual([null, null, 'witness', 'rsk', 'unknown']);
    expect(leadingText(cb.outputs[4].opReturn!.dataHex)).toBe('hello');
  });

  it('subsidy and the fees the coinbase claims', () => {
    expect(cb.subsidySats).toBe(312_500_000);
    expect(cb.totalSats).toBe(312_500_000 + 1_234_567 + 1000);
    expect(cb.feesSats).toBe(1_235_567);
    expect(btc8(cb.feesSats)).toBe('0.01235567');
    expect(btc8(-5)).toBe('−0.00000005');
  });

  it('no witness commitment: no witness, size is the stripped size', () => {
    const plain = COINBASE1 + EN1 + EN2 + 'ffffffff' + '01' + out(312_500_000, P2PKH) + '00000000';
    const c = blockCoinbase(plain, H);
    expect(c).toMatchObject({ ok: true, segwit: false, size: plain.length / 2, weight: plain.length * 2 });
  });

  it('never throws on junk', () => {
    for (const junk of ['', 'zz', '00', '0100', 'ab'.repeat(200_001)]) {
      const c = blockCoinbase(junk, H);
      expect(c.ok).toBe(false);
      expect(c.outputs).toEqual([]);
    }
  });
});

describe('scriptType', () => {
  const t = (hex: string) => scriptType(Uint8Array.from(Buffer.from(hex, 'hex')));
  it('names the standard patterns', () => {
    expect(t(P2PKH)).toBe('p2pkh');
    expect(t('a914' + '00'.repeat(20) + '87')).toBe('p2sh');
    expect(t(P2WPKH)).toBe('p2wpkh');
    expect(t('0020' + '00'.repeat(32))).toBe('p2wsh');
    expect(t('5120' + '00'.repeat(32))).toBe('p2tr');
    expect(t('21' + '02'.repeat(33) + 'ac')).toBe('p2pk');
    expect(t('6a')).toBe('op_return');
    expect(t('51')).toBe('nonstandard');
  });
});
