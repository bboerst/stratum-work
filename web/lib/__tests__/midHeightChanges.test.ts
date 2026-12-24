/**
 * Unit tests for rare mid-height template change detection (lib/midHeightChanges.ts; #460):
 * coinbase tag changes, payout output changes, block version changes, normal non-change controls,
 * cross-connection deduplication, COINBASE_REDACT privacy, and edge/unparseable cases.
 */
import { describe, expect, it } from 'vitest';
import {
  BIP320_ROLLING_MASK, MAX_CHANGE_VALUES, detectMidHeightChanges, normalizeCoinbaseTag, sameTagFamily, versionBase,
  type MidHeightTemplateRow,
} from '../midHeightChanges';
import { parseRedactions, redactCoinbase } from '../connectionMask';

const le = (n: number, bytes: number) => {
  let out = '';
  for (let i = 0; i < bytes; i++) out += (Math.floor(n / 256 ** i) % 256).toString(16).padStart(2, '0');
  return out;
};
const hexAscii = (s: string) => Buffer.from(s, 'ascii').toString('hex');
const varint = (n: number) => (n < 0xfd ? le(n, 1) : `fd${le(n, 2)}`);

const P2WPKH_A = `0014${'11'.repeat(20)}`;
const P2WPKH_B = `0014${'22'.repeat(20)}`;
const P2WPKH_C = `0014${'33'.repeat(20)}`;
const P2WPKH_D = `0014${'44'.repeat(20)}`;
const P2PKH_A = `76a914${'aa'.repeat(20)}88ac`;
const WITNESS_OPRET_1 = `6a24aa21a9ed${'01'.repeat(32)}`;
const WITNESS_OPRET_2 = `6a24aa21a9ed${'ff'.repeat(32)}`;
const OCB1_OPRET_1 = `6a144f434231${'10'.repeat(16)}`;
const OCB1_OPRET_2 = `6a144f434231${'20'.repeat(16)}`;
const NONSTD_SCRIPT_1 = `4104${'ab'.repeat(64)}ac`;
const NONSTD_SCRIPT_2 = `4104${'cd'.repeat(64)}ac`;

interface TemplateOpts {
  feed?: string;
  source_id?: number;
  version?: number | string;
  txVersion?: number;
  height?: number;
  /** Raw hex placed inside scriptSig between the BIP34 height push and extranonce1. */
  sigBeforeHex?: string;
  /** ASCII tag pushed (or written raw) before extranonce1 when sigBeforeHex is omitted. */
  tag?: string;
  /** Extra hex placed right after the tag before extranonce1 (e.g. random binary bytes). */
  trailingSigHex?: string;
  /** Raw hex placed inside scriptSig AFTER extranonce2 (at the start of coinbase2). */
  sigAfterHex?: string;
  en1Len?: number;
  en2Len?: number;
  /** Override the declared extranonce2_length on the row (to test repair). */
  declaredEn2Len?: number;
  outputs?: { value: number; scriptHex: string }[];
  ntime?: number;
}

/** Build a valid Stratum coinbase1/coinbase2 pair with known structure for tests. */
function makeRow(o: TemplateOpts = {}): MidHeightTemplateRow {
  const height = o.height ?? 900_100;
  const en1Len = o.en1Len ?? 4;
  const en2Len = o.en2Len ?? 8;
  const heightPush = `03${le(height, 3)}`;
  const tagHex = o.sigBeforeHex ?? (o.tag ? `${le(o.tag.length, 1)}${hexAscii(o.tag)}` : '');
  const beforeEn = heightPush + tagHex + (o.trailingSigHex ?? '');
  const afterEn = o.sigAfterHex ?? '';
  const sigLen = beforeEn.length / 2 + en1Len + en2Len + afterEn.length / 2;
  const cb1 = le(o.txVersion ?? 2, 4) + '01' + '00'.repeat(32) + 'ffffffff' + varint(sigLen) + beforeEn;
  const outs = o.outputs ?? [
    { value: 312_500_000, scriptHex: P2WPKH_A },
    { value: 0, scriptHex: WITNESS_OPRET_1 },
  ];
  const outHex = outs.map(x => le(x.value, 8) + varint(x.scriptHex.length / 2) + x.scriptHex).join('');
  const cb2 = afterEn + 'ffffffff' + varint(outs.length) + outHex + '00000000';
  return {
    feed: o.feed ?? 'Alpha',
    source_id: o.source_id ?? 1,
    version: o.version ?? 0x20000000,
    coinbase1: cb1,
    coinbase2: cb2,
    extranonce1_len: en1Len,
    extranonce2_length: o.declaredEn2Len ?? en2Len,
    ntime: o.ntime ?? 1_797_354_100,
  };
}

describe('versionBase', () => {
  it('clears BIP320 general-purpose rolling bits (0x1fffe000) while keeping signaling and top bits', () => {
    expect(BIP320_ROLLING_MASK).toBe(0x1fffe000);
    expect(versionBase(0x20000000)).toBe(0x20000000);
    expect(versionBase(0x20002000)).toBe(0x20000000);
    expect(versionBase(0x3fffe000)).toBe(0x20000000);
    expect(versionBase(0x20000010)).toBe(0x20000010);   // BIP-110 bit 4
    expect(versionBase(0x20004010)).toBe(0x20000010);   // rolled + bit 4
    expect(versionBase('20000004')).toBe(0x20000004);
    expect(versionBase('0x20000000')).toBe(0x20000000);
    expect(versionBase('not-hex')).toBeNull();
    expect(versionBase(-1)).toBeNull();
  });
});

describe('coinbase tag normalization and clustering helpers', () => {
  it('folds counters and punctuation edges while distinguishing genuinely different tags', () => {
    expect(normalizeCoinbaseTag('Mined by PoolA959')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA971')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA <')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA1023>')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('/PoolA/629/')).toBe('poola');
    expect(normalizeCoinbaseTag('/PoolA/639/')).toBe('poola');
    expect(sameTagFamily(normalizeCoinbaseTag('Mined by PoolA'), normalizeCoinbaseTag('Mined by PoolAv'))).toBe(true);
    expect(sameTagFamily(normalizeCoinbaseTag('/PoolA/g'), normalizeCoinbaseTag('/PoolA/f'))).toBe(true);
    expect(sameTagFamily(normalizeCoinbaseTag('Mined by PoolA'), normalizeCoinbaseTag('Mined by PoolB'))).toBe(false);
    expect(sameTagFamily(normalizeCoinbaseTag('/PoolA/'), normalizeCoinbaseTag('/PoolB/'))).toBe(false);
    expect(sameTagFamily(normalizeCoinbaseTag('/PoolA/'), '')).toBe(false);
  });
});

describe('detectMidHeightChanges: true positives', () => {
  it('detects a mid-height coinbase tag change on a connection', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolTwo/' }),
    ]);
    expect(changes).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['/PoolOne/', '/PoolTwo/'], distinct: 2, connections: 1 },
    ]);
  });

  it('detects distinct tags that share a common phrase prefix (Mined by PoolA -> Mined by PoolB)', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by PoolA' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by PoolB' }),
    ]);
    expect(changes).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['Mined by PoolA', 'Mined by PoolB'], distinct: 2, connections: 1 },
    ]);
  });

  it('detects a coinbase tag being dropped or added mid-height', () => {
    const dropped = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '' }),
    ]);
    expect(dropped).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['/PoolOne/', ''], distinct: 2, connections: 1 },
    ]);

    const added = detectMidHeightChanges([
      makeRow({ feed: 'Beta', source_id: 1, tag: '' }),
      makeRow({ feed: 'Beta', source_id: 1, tag: '/PoolOne/' }),
    ]);
    expect(added).toEqual([
      { feed: 'Beta', what: 'tag', values: ['', '/PoolOne/'], distinct: 2, connections: 1 },
    ]);
  });

  it('detects a mid-height payout address change', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 312_500_000, scriptHex: P2WPKH_A }, { value: 0, scriptHex: WITNESS_OPRET_1 }] }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 312_600_000, scriptHex: P2PKH_A }, { value: 0, scriptHex: WITNESS_OPRET_2 }] }),
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ feed: 'Alpha', what: 'payout', distinct: 2, connections: 1 });
    expect(changes[0].values).toHaveLength(2);
    expect(changes[0].values[0]).toMatch(/^bc1q/);
    expect(changes[0].values[1]).toMatch(/^1/);
  });

  it('detects multi-output payout changes and disambiguates when only the 3rd output changes', () => {
    const changes = detectMidHeightChanges([
      makeRow({
        feed: 'Alpha', source_id: 1, tag: '/PoolOne/',
        outputs: [
          { value: 100_000_000, scriptHex: P2WPKH_A },
          { value: 100_000_000, scriptHex: P2WPKH_B },
          { value: 112_500_000, scriptHex: P2WPKH_C },
        ],
      }),
      makeRow({
        feed: 'Alpha', source_id: 1, tag: '/PoolOne/',
        outputs: [
          { value: 100_000_000, scriptHex: P2WPKH_A },
          { value: 100_000_000, scriptHex: P2WPKH_B },
          { value: 112_500_000, scriptHex: P2WPKH_D },
        ],
      }),
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0].what).toBe('payout');
    expect(changes[0].values[0]).not.toBe(changes[0].values[1]);
    expect(changes[0].values[0]).toContain('#3:');
    expect(changes[0].values[1]).toContain('#3:');
  });

  it('detects a non-standard payout script change and payout removal', () => {
    const nonStd = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 312_500_000, scriptHex: NONSTD_SCRIPT_1 }] }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 312_500_000, scriptHex: NONSTD_SCRIPT_2 }] }),
    ]);
    expect(nonStd).toHaveLength(1);
    expect(nonStd[0].values[0]).toMatch(/^script:/);
    expect(nonStd[0].values[1]).toMatch(/^script:/);
    expect(nonStd[0].values[0]).not.toBe(nonStd[0].values[1]);

    const removed = detectMidHeightChanges([
      makeRow({ feed: 'Beta', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 312_500_000, scriptHex: P2WPKH_A }, { value: 0, scriptHex: WITNESS_OPRET_1 }] }),
      makeRow({ feed: 'Beta', source_id: 1, tag: '/PoolOne/', outputs: [{ value: 0, scriptHex: WITNESS_OPRET_1 }] }),
    ]);
    expect(removed).toHaveLength(1);
    expect(removed[0].values[1]).toBe('(no payout output)');
  });

  it('detects a mid-height block version signaling or top-bit change', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x20000000 }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x20000010 }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x40000000 }),
    ]);
    expect(changes).toEqual([
      { feed: 'Alpha', what: 'version', values: ['0x20000000', '0x20000010', '0x40000000'], distinct: 3, connections: 1 },
    ]);
  });

  it('caps values at MAX_CHANGE_VALUES while keeping exact distinct count', () => {
    const rows = [0x20000000, 0x20000001, 0x20000002, 0x20000004, 0x20000008, 0x20000010].map(version =>
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version }),
    );
    const changes = detectMidHeightChanges(rows);
    expect(changes).toHaveLength(1);
    expect(changes[0].values).toHaveLength(MAX_CHANGE_VALUES);
    expect(changes[0].distinct).toBe(6);
  });

  it('deduplicates across multiple connections of the same feed and sorts deterministically', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Beta', source_id: 10, tag: '/PoolOne/', version: 0x20000000 }),
      makeRow({ feed: 'Beta', source_id: 10, tag: '/PoolTwo/', version: 0x20000010 }),
      makeRow({ feed: 'Beta', source_id: 11, tag: '/PoolOne/', version: 0x20000000 }),
      makeRow({ feed: 'Beta', source_id: 11, tag: '/PoolTwo/', version: 0x20000010 }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolA/', outputs: [{ value: 312_500_000, scriptHex: P2WPKH_A }] }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolA/', outputs: [{ value: 312_500_000, scriptHex: P2WPKH_B }] }),
    ]);
    expect(changes.map(c => [c.feed, c.what, c.connections])).toEqual([
      ['Alpha', 'payout', 1],
      ['Beta', 'tag', 2],
      ['Beta', 'version', 2],
    ]);
  });
});

describe('detectMidHeightChanges: normal non-change controls (zero false positives)', () => {
  it('ignores normal changes: ntime, output values, OP_RETURN commitments, extranonce lengths, coinbase tx version, and BIP320 rolling bits', () => {
    const changes = detectMidHeightChanges([
      makeRow({
        feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x20000000, txVersion: 0x12345678,
        en1Len: 4, en2Len: 8, ntime: 1_797_354_100,
        outputs: [
          { value: 312_500_000, scriptHex: P2WPKH_A },
          { value: 0, scriptHex: WITNESS_OPRET_1 },
          { value: 0, scriptHex: OCB1_OPRET_1 },
        ],
      }),
      makeRow({
        feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x20002000, txVersion: 0x87654321,
        en1Len: 8, en2Len: 4, ntime: 1_797_354_145,
        outputs: [
          { value: 319_876_543, scriptHex: P2WPKH_A },
          { value: 0, scriptHex: WITNESS_OPRET_2 },
          { value: 0, scriptHex: OCB1_OPRET_2 },
        ],
      }),
      makeRow({
        feed: 'Alpha', source_id: 1, tag: '/PoolOne/', version: 0x3fffe000, txVersion: 0xdeadbeef,
        en1Len: 4, en2Len: 8, ntime: 1_797_354_200,
        outputs: [
          { value: 325_000_000, scriptHex: P2WPKH_A },
          { value: 0, scriptHex: WITNESS_OPRET_1 },
        ],
      }),
    ]);
    expect(changes).toEqual([]);
  });

  it('ignores coinbase tag counters, trailing random printable binary bytes, and spurious later printable runs', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool', trailingSigHex: 'a2007307' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool', trailingSigHex: '76001302' }),   // 'v' glued to tag
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool959', trailingSigHex: '3c00' }),    // counter + '<'
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool971', trailingSigHex: '3e00' }),    // counter + '>'
      makeRow({ feed: 'Beta', source_id: 2, tag: 'BetaPool/629/', trailingSigHex: '00112233' }),
      makeRow({ feed: 'Beta', source_id: 2, tag: 'BetaPool/639/', trailingSigHex: '5d0070442b422300' }), // ']' + spurious 5-char run
      makeRow({ feed: 'Gamma', source_id: 3, tag: '/GammaPool/', trailingSigHex: '6700' }),              // '/GammaPool/g'
      makeRow({ feed: 'Gamma', source_id: 3, tag: '/GammaPool/', trailingSigHex: '6600' }),              // '/GammaPool/f'
    ]);
    expect(changes).toEqual([]);
  });

  it('ignores accidental push-opcode bytes (0x05/0x06) before a tag in non-push-only scriptSigs', () => {
    // Mirrors the real-world layout where a random 0x06 byte right before a tag would otherwise look like OP_PUSHBYTES_6
    const rawTagHex = hexAscii('/slush/');
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `1139726116${rawTagHex}` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `5606df5e16${rawTagHex}` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `05d2576416${rawTagHex}` }),
    ]);
    expect(changes).toEqual([]);
  });

  it('ignores steady regional tag differences across separate connections of the same feed', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'AlphaPool/FRA' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'AlphaPool/FRA' }),
      makeRow({ feed: 'Alpha', source_id: 2, tag: 'AlphaPool/IAD' }),
      makeRow({ feed: 'Alpha', source_id: 2, tag: 'AlphaPool/IAD' }),
    ]);
    expect(changes).toEqual([]);
  });

  it('ignores a pushed Unix timestamp changing inside scriptSig', () => {
    const t1 = 1_797_354_100;
    const t2 = 1_797_354_140;
    const tagHex = `${le('/PoolOne/'.length, 1)}${hexAscii('/PoolOne/')}`;
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `04${le(t1, 4)}${tagHex}`, ntime: t1 }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `04${le(t2, 4)}${tagHex}`, ntime: t2 }),
    ]);
    expect(changes).toEqual([]);
  });
});

describe('detectMidHeightChanges: privacy, repair, and edge cases', () => {
  it('applies COINBASE_REDACT before tag extraction so collector accounts never appear', () => {
    const { redactions } = parseRedactions('Alpha=secretlogin');
    const texts = redactions.get('Alpha')!;
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolA/secretlogin/' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolB/secretlogin/' }),
    ], { redact: (_feed, hex) => redactCoinbase(hex, texts) });
    expect(changes).toHaveLength(1);
    expect(JSON.stringify(changes)).not.toContain('secretlogin');
    expect(changes[0].values).toEqual(['/PoolA/***********/', '/PoolB/***********/']);
  });

  it('handles empty input, single templates, and unparseable coinbases without throwing', () => {
    expect(detectMidHeightChanges([])).toEqual([]);
    expect(detectMidHeightChanges([makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/' })])).toEqual([]);
    // Unparseable coinbase is skipped for tag/payout, while block version changes are still detected.
    const changes = detectMidHeightChanges([
      { feed: 'Alpha', source_id: 1, version: 0x20000000, coinbase1: 'deadbeef', coinbase2: 'cafe', extranonce1_len: 4, extranonce2_length: 8 },
      { feed: 'Alpha', source_id: 1, version: 0x20000010, coinbase1: 'deadbeef', coinbase2: 'cafe', extranonce1_len: 4, extranonce2_length: 8 },
    ]);
    expect(changes).toEqual([
      { feed: 'Alpha', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
    ]);
  });

  it('repairs a uniquely mismatched extranonce2_length in 0..16', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolOne/', en2Len: 8, declaredEn2Len: 4 }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: '/PoolTwo/', en2Len: 8, declaredEn2Len: 4 }),
    ]);
    expect(changes).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['/PoolOne/', '/PoolTwo/'], distinct: 2, connections: 1 },
    ]);
  });

  it('sanitizes backticks and caps long coinbase tags for safe display', () => {
    const longTagA = `/PoolA/${'x'.repeat(80)}/`;
    const longTagB = '/PoolB/`injected`\n## Heading';
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: longTagA }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: longTagB }),
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0].values[0].length).toBeLessThanOrEqual(48);
    expect(changes[0].values[1]).not.toContain('`');
    expect(changes[0].values[1]).not.toContain('\n');
  });
});
