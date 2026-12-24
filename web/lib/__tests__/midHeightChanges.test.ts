/**
 * Unit tests for rare mid-height template change detection (lib/midHeightChanges.ts; #460):
 * coinbase tag changes, payout output changes, block version changes, normal non-change controls,
 * cross-connection deduplication, COINBASE_REDACT privacy, and edge/unparseable cases.
 */
import { describe, expect, it } from 'vitest';
import {
  BIP320_ROLLING_MASK, MAX_CHANGE_VALUES, detectMidHeightChanges, normalizeCoinbaseTag, versionBase,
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
const AUXPOW_HEX = `fabe6d6d${'aa'.repeat(32)}08000000fc0c5767`;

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

describe('normalizeCoinbaseTag', () => {
  it('folds counters and punctuation edges while keeping letters, domains, and suffixes distinct', () => {
    expect(normalizeCoinbaseTag('Mined by PoolA959')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA971')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA <')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('Mined by PoolA1023>')).toBe('mined by poola');
    expect(normalizeCoinbaseTag('/PoolA/629/')).toBe('poola');
    expect(normalizeCoinbaseTag('/PoolA/639/')).toBe('poola');
    expect(normalizeCoinbaseTag('PoolA/east')).not.toBe(normalizeCoinbaseTag('PoolA/west'));
    expect(normalizeCoinbaseTag('/PoolX/g')).not.toBe(normalizeCoinbaseTag('/PoolX/s'));
    expect(normalizeCoinbaseTag('Mined by PoolA')).not.toBe(normalizeCoinbaseTag('Mined by PoolAB'));
    expect(normalizeCoinbaseTag('slush')).not.toBe(normalizeCoinbaseTag('slushpool'));
    expect(normalizeCoinbaseTag('PoolZ')).not.toBe(normalizeCoinbaseTag('PoolZ.com'));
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

  it('detects single-connection region, server-letter, word-prefix, and domain tag switches (bare and with same-length trailing binary nonces)', () => {
    const cases: [string, string][] = [
      ['PoolA/east', 'PoolA/west'],
      ['/PoolX/g', '/PoolX/s'],
      ['Mined by PoolA', 'Mined by PoolAB'],
      ['slush', 'slushpool'],
      ['PoolZ', 'PoolZ.com'],
    ];
    for (const [first, second] of cases) {
      const bare = detectMidHeightChanges([
        makeRow({ feed: 'Alpha', source_id: 1, tag: first }),
        makeRow({ feed: 'Alpha', source_id: 1, tag: second }),
      ]);
      expect(bare, `bare ${first} -> ${second}`).toEqual([
        { feed: 'Alpha', what: 'tag', values: [first, second], distinct: 2, connections: 1 },
      ]);

      // Even when each tag is immediately followed by a non-printable binary nonce in a non-push-only script,
      // the shorter tag's trailing binary nonce must NOT mask the extra letters of the longer tag.
      const withNonce = detectMidHeightChanges([
        makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${hexAscii(first)}a20073070de575c8` }),
        makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${hexAscii(second)}b40013020de5c9d3` }),
      ]);
      expect(withNonce, `with nonce ${first} -> ${second}`).toEqual([
        { feed: 'Alpha', what: 'tag', values: [first, second], distinct: 2, connections: 1 },
      ]);
    }

    // Bare single-letter word-end switch ("Mined by PoolA" -> "Mined by PoolB") is detected when not glued directly
    // to a varying non-printable binary trailer.
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by PoolA' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by PoolB' }),
    ])).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['Mined by PoolA', 'Mined by PoolB'], distinct: 2, connections: 1 },
    ]);
  });

  it('detects different-length prefix switches with 0x00-leading trailers and push-only two-push equal-length switches, while conservatively masking raw-concatenated equal-length binary overlap', () => {
    const pushPayload = (tag: string, trailerHex: string) => {
      const payload = `${hexAscii(tag)}${trailerHex}`;
      return `${le(payload.length / 2, 1)}${payload}`;
    };
    const rawPayload = (tag: string, trailerHex: string) => `${hexAscii(tag)}${trailerHex}`;

    // 1. Shorter tag + 0x00-leading (or 0xa200-leading) trailer vs longer tag + 0x0000-leading trailer (raw & pushed)
    for (const [label, sigA, sigB] of [
      ['0000 raw', rawPayload('Mined by PoolA', '000073070de575c8'), rawPayload('Mined by PoolAB', '000013020de5c9d3')],
      ['0000 pushed', pushPayload('Mined by PoolA', '000073070de575c8'), pushPayload('Mined by PoolAB', '000013020de5c9d3')],
      ['a200 raw', rawPayload('Mined by PoolA', 'a20073070de575c8'), rawPayload('Mined by PoolAB', '000013020de5c9d3')],
      ['a200 pushed', pushPayload('Mined by PoolA', 'a20073070de575c8'), pushPayload('Mined by PoolAB', '000013020de5c9d3')],
    ] as const) {
      const res = detectMidHeightChanges([
        makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: sigA }),
        makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: sigB }),
      ]);
      expect(res, label).toEqual([
        { feed: 'Alpha', what: 'tag', values: ['Mined by PoolA', 'Mined by PoolAB'], distinct: 2, connections: 1 },
      ]);
    }

    // 2. Push-only scriptSig with separate tag push + binary nonce push: even when total scriptSig length stays
    //    identical, push-only splitting isolates the tag push so every switch is detected.
    const pushTwo = (tag: string, nonceHex: string) =>
      `${le(tag.length, 1)}${hexAscii(tag)}${le(nonceHex.length / 2, 1)}${nonceHex}`;
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: pushTwo('slush', 'a2b3c4d5e6f708090a0b0c0d') }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: pushTwo('slushpool', '918293a4b5c6d7e8') }),
    ])).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['slush', 'slushpool'], distinct: 2, connections: 1 },
    ]);
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: pushTwo('Mined by PoolA', 'a20073070de575c8') }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: pushTwo('Mined by PoolB', 'b40013020de5c9d3') }),
    ])).toEqual([
      { feed: 'Alpha', what: 'tag', values: ['Mined by PoolA', 'Mined by PoolB'], distinct: 2, connections: 1 },
    ]);

    // 3. Documented conservative boundary: raw-concatenated equal-length trade-offs where the longer tag's extra
    //    bytes land on offsets carrying non-printable bytes in same-length peer templates are conservatively masked
    //    to avoid false positives from random printable binary nonces.
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: rawPayload('Mined by PoolA', 'a20073070de575c801') }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: rawPayload('Mined by PoolAB', '000013020de5c9d3') }),
    ])).toEqual([]);
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: rawPayload('slush', 'a2b3c4d5e6f708090a0b0c0d') }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: rawPayload('slushpool', '918293a4b5c6d7e8') }),
    ])).toEqual([]);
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

  it('ignores coinbase tag counters, trailing punctuation, and byte-proven random binary nonces after a tag (with or without AuxPoW)', () => {
    const betaTag = hexAscii('PoolBeta/629/');
    const betaTag2 = hexAscii('PoolBeta/639/');
    const secTag = hexAscii('Mined by AlphaPool');
    const changes = detectMidHeightChanges([
      // Non-push-only script: tag + binary nonce whose first byte is sometimes non-printable (0xa2) and sometimes 'v' (0x76),
      // including an empty-block template that appends a trailing 0x01 flag byte even when earlier trailer bytes repeat
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${secTag}a20073070de575c8` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${secTag}760013020de5c9d3` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `19${secTag}760013020de5c9d301` }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool959', trailingSigHex: '3c00' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'Mined by AlphaPool971', trailingSigHex: '3e00' }),
      // Empty template omits AuxPoW so the 4 random bytes sit right after the tag; non-empty templates include AuxPoW before the 4 random bytes
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `04${le(1_797_354_100, 4)}${betaTag}48d67006`, ntime: 1_797_354_100 }),
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `04${le(1_797_354_110, 4)}${betaTag2}${AUXPOW_HEX}f3b92c6c`, ntime: 1_797_354_110 }),
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `04${le(1_797_354_120, 4)}${betaTag2}${AUXPOW_HEX}03a787a0`, ntime: 1_797_354_120 }),
      // Cleanly push-only script with a separate binary counter push after the tag push
      makeRow({ feed: 'Gamma', source_id: 3, sigBeforeHex: `08${hexAscii('/PoolX/g')}03364b63` }),
      makeRow({ feed: 'Gamma', source_id: 3, sigBeforeHex: `08${hexAscii('/PoolX/g')}03444c6a` }),
    ]);
    expect(changes).toEqual([]);
  });

  it('keeps zero false positives on 2-row binary nonces, 2-row all-printable leading nonce bytes, and 2–5 byte printable nonces', () => {
    const tag = hexAscii('Mined by AlphaPool');
    // 2-row uint16 nonce (0xa200 vs 0x7600='v')
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${tag}a20073070de575c8` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${tag}760013020de5c9d3` }),
    ])).toEqual([]);

    // 2-row all-printable uint16 nonce (0x4200='B' vs 0x7600='v')
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${tag}420073070de575c8` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: `18${tag}760013020de5c9d3` }),
    ])).toEqual([]);

    // 2-row 4-byte random nonce (0x48='H' vs 0xf3, and all-printable 0x48='H' vs 0x42='B')
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `16${tag}48d67006` }),
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `16${tag}f3b92c6c` }),
    ])).toEqual([]);
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `16${tag}48d67006` }),
      makeRow({ feed: 'Beta', source_id: 2, sigBeforeHex: `16${tag}42b92c6c` }),
    ])).toEqual([]);

    // 3-row 2-byte accidental printable nonce prefix (0x76 0x41 = "vA") vs non-printable peers
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Gamma', source_id: 3, sigBeforeHex: `18${tag}a2b373070de575c8` }),
      makeRow({ feed: 'Gamma', source_id: 3, sigBeforeHex: `18${tag}c4d513020de5c9d3` }),
      makeRow({ feed: 'Gamma', source_id: 3, sigBeforeHex: `18${tag}7641a3070de5f1a4` }),
    ])).toEqual([]);

    // 4-byte and 5-byte letter-heavy accidental printable nonces ("abcd", "pool", "abcde") vs non-printable peers
    for (const nonce of ['abcd', 'pool']) {
      expect(detectMidHeightChanges([
        makeRow({ feed: 'Delta', source_id: 4, sigBeforeHex: `16${tag}f3b92c6c` }),
        makeRow({ feed: 'Delta', source_id: 4, sigBeforeHex: `16${tag}${hexAscii(nonce)}` }),
      ]), `4-byte printable nonce ${nonce}`).toEqual([]);
    }
    expect(detectMidHeightChanges([
      makeRow({ feed: 'Delta', source_id: 4, sigBeforeHex: `17${tag}f3b92c6ca1` }),
      makeRow({ feed: 'Delta', source_id: 4, sigBeforeHex: `17${tag}${hexAscii('abcde')}` }),
    ]), '5-byte printable nonce abcde').toEqual([]);
  });

  it('ignores accidental push-opcode bytes (0x05/0x06) before a tag in non-push-only scriptSigs', () => {
    const rawTagHex = hexAscii('/tagname/');
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `1139726116${rawTagHex}` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `5606df5e16${rawTagHex}` }),
      makeRow({ feed: 'Alpha', source_id: 1, sigBeforeHex: '07650200031592d2', sigAfterHex: `05d2576416${rawTagHex}` }),
    ]);
    expect(changes).toEqual([]);
  });

  it('ignores steady regional tag differences across separate connections of the same feed', () => {
    const changes = detectMidHeightChanges([
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'PoolA/east' }),
      makeRow({ feed: 'Alpha', source_id: 1, tag: 'PoolA/east' }),
      makeRow({ feed: 'Alpha', source_id: 2, tag: 'PoolA/west' }),
      makeRow({ feed: 'Alpha', source_id: 2, tag: 'PoolA/west' }),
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
