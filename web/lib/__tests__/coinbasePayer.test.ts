import { describe, expect, it } from 'vitest';
import { addressFromScript } from '../../utils/addressFromScript';
import { createPoolIdentifier, reassembleCoinbasePayer, type PoolRule } from '../coinbasePayer';

// Synthetic coinbases and pools only (public repository).

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function u64le(v: bigint): string {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b.toString('hex');
}

function varint(n: number): string {
  return n.toString(16).padStart(2, '0');
}

/** Build synthetic (cb1, en1, en2len, cb2) for a coinbase with given scriptSig tag and output scripts (hex). */
function buildCoinbase(opts: { tag?: string; scripts: string[]; en2len?: number; storedEn2len?: number }) {
  const tagHex = Buffer.from(opts.tag ?? '', 'utf8').toString('hex');
  const en1 = 'c0ffee01';
  const actualEn2 = opts.en2len ?? 4;
  const heightPush = '0340420f';
  const sigLen = heightPush.length / 2 + tagHex.length / 2 + en1.length / 2 + actualEn2;
  const cb1 = '0100000001' + '00'.repeat(32) + 'ffffffff' + varint(sigLen) + heightPush + tagHex;
  let outs = varint(opts.scripts.length);
  for (const sp of opts.scripts) {
    outs += u64le(BigInt(312_500_000)) + varint(sp.length / 2) + sp;
  }
  const cb2 = 'ffffffff' + outs + '00000000';
  return { cb1, en1, storedEn2len: opts.storedEn2len ?? actualEn2, cb2 };
}

const P2PKH_SCRIPT = '76a914' + '11'.repeat(20) + '88ac';
const P2SH_SCRIPT = 'a914' + '22'.repeat(20) + '87';
const P2WPKH_SCRIPT = '0014' + '33'.repeat(20);
const P2TR_SCRIPT = '5120' + '44'.repeat(32);
const OP_RETURN = '6a04deadbeef';

const addrOf = (scriptHex: string) => addressFromScript(Buffer.from(scriptHex, 'hex'))!;

describe('reassembleCoinbasePayer', () => {
  it('extracts P2PKH, P2SH, P2WPKH, and P2TR output addresses and ignores OP_RETURN', () => {
    const { cb1, en1, storedEn2len, cb2 } = buildCoinbase({
      tag: '/SyntheticPool/',
      scripts: [P2PKH_SCRIPT, P2SH_SCRIPT, P2WPKH_SCRIPT, P2TR_SCRIPT, OP_RETURN],
    });
    const payer = reassembleCoinbasePayer(cb1, en1, storedEn2len, cb2);
    expect(payer).not.toBeNull();
    expect(payer!.addresses).toEqual([
      addrOf(P2PKH_SCRIPT),
      addrOf(P2SH_SCRIPT),
      addrOf(P2WPKH_SCRIPT),
      addrOf(P2TR_SCRIPT),
    ]);
    expect(Buffer.from(payer!.scriptSig).toString('utf8')).toContain('/SyntheticPool/');
  });

  it('repairs a wrong stored extranonce2_length when exactly one length in 0..16 parses', () => {
    const { cb1, en1, cb2 } = buildCoinbase({
      tag: '/RepairedPool/',
      scripts: [P2WPKH_SCRIPT],
      en2len: 8,
      storedEn2len: 4,
    });
    const payer = reassembleCoinbasePayer(cb1, en1, 4, cb2);
    expect(payer).not.toBeNull();
    expect(payer!.addresses).toEqual([addrOf(P2WPKH_SCRIPT)]);
  });

  it('returns null for unparseable coinbases or non-null prevout transactions', () => {
    expect(reassembleCoinbasePayer('deadbeef', '', 4, 'cafe')).toBeNull();
    // non-null prevout (txid != 00..00)
    const { cb1, en1, storedEn2len, cb2 } = buildCoinbase({ scripts: [P2PKH_SCRIPT] });
    const badPrevout = cb1.slice(0, 10) + 'ff' + cb1.slice(12);
    expect(reassembleCoinbasePayer(badPrevout, en1, storedEn2len, cb2)).toBeNull();
  });

  it('rejects a coinbase with zero outputs', () => {
    const { cb1, en1, storedEn2len, cb2 } = buildCoinbase({ scripts: [] });
    expect(reassembleCoinbasePayer(cb1, en1, storedEn2len, cb2)).toBeNull();
  });
});

describe('createPoolIdentifier', () => {
  const pools: PoolRule[] = [
    { id: 1, name: 'Pool One', addresses: [addrOf(P2PKH_SCRIPT)], tags: ['/PoolOne/'] },
    { id: 2, name: 'Pool Two', addresses: [addrOf(P2WPKH_SCRIPT)], tags: ['/PoolTwo/'], regexes: ['two-pool-\\d+'] },
    { id: 3, name: 'Pool Three', addresses: [], tags: ['/PoolThree/'] },
  ];
  const identify = createPoolIdentifier(pools);

  it('prefers output address over scriptSig tag', () => {
    const { cb1, en1, storedEn2len, cb2 } = buildCoinbase({
      tag: '/PoolThree/',
      scripts: [P2WPKH_SCRIPT],
    });
    expect(identify(cb1, en1, storedEn2len, cb2)).toBe('Pool Two');
  });

  it('matches pool id order when a coinbase pays multiple listed pools', () => {
    // Output 0 pays Pool Two, Output 1 pays Pool One -> Pool One comes first in pool id order
    const { cb1, en1, storedEn2len, cb2 } = buildCoinbase({
      scripts: [P2WPKH_SCRIPT, P2PKH_SCRIPT],
    });
    expect(identify(cb1, en1, storedEn2len, cb2)).toBe('Pool One');
  });

  it('falls back to scriptSig tag and case-insensitive regex when no output address matches', () => {
    const tagged = buildCoinbase({ tag: '/PoolThree/', scripts: [P2TR_SCRIPT] });
    expect(identify(tagged.cb1, tagged.en1, tagged.storedEn2len, tagged.cb2)).toBe('Pool Three');

    const regexed = buildCoinbase({ tag: 'MINED BY TWO-POOL-42', scripts: [P2TR_SCRIPT] });
    expect(identify(regexed.cb1, regexed.en1, regexed.storedEn2len, regexed.cb2)).toBe('Pool Two');
  });

  it('returns null for unidentified or unparseable coinbases', () => {
    const unknown = buildCoinbase({ tag: '/Nobody/', scripts: [P2TR_SCRIPT] });
    expect(identify(unknown.cb1, unknown.en1, unknown.storedEn2len, unknown.cb2)).toBeNull();
    expect(identify('00', '', 4, '00')).toBeNull();
  });

  it('uses hex helper cleanly for binary scriptSig bytes', () => {
    const binaryTag = hex(new Uint8Array([0xff, 0xfe])) + Buffer.from('/PoolOne/').toString('hex');
    const en1 = 'c0ffee01';
    const sigLen = 4 + binaryTag.length / 2 + 4 + 4;
    const cb1 = '0100000001' + '00'.repeat(32) + 'ffffffff' + varint(sigLen) + '0340420f' + binaryTag;
    const cb2 = 'ffffffff01' + u64le(BigInt(312_500_000)) + varint(OP_RETURN.length / 2) + OP_RETURN + '00000000';
    expect(identify(cb1, en1, 4, cb2)).toBe('Pool One');
  });
});
