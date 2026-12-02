import { describe, expect, it } from 'vitest';
import { buildPoolAddressMap, learnPoolAddresses, outputsLabel, poolForAddress, poolLine, shortAddress } from '../poolAddresses';

const A = 'bc1qaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';     // Pool A's
const B = '3BbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbB';             // Pool B's
const X = 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx9';      // the excluded pool's
const U = '1Uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu7';              // in no pool's list

const POOLS = [
  { name: 'Pool A', addresses: [A] },
  { name: 'Pool B', addresses: [B] },
  { name: 'Excluded Pool', addresses: [X] },
];
const MAP = buildPoolAddressMap(POOLS, ['excluded pool']);
const out = (address?: string, value = 1) => ({ address, value });

describe('buildPoolAddressMap', () => {
  it('maps each listed address to its pool', () => {
    expect(MAP).toEqual({ [A]: { pool: 'Pool A' }, [B]: { pool: 'Pool B' } });
  });

  it('leaves excluded pools out (case-insensitive), with any address they list', () => {
    expect(Object.values(MAP).map(l => l.pool)).not.toContain('Excluded Pool');
    const shared = buildPoolAddressMap([{ name: 'Pool A', addresses: [A, X] }, ...POOLS.slice(2)], ['Excluded Pool']);
    expect(shared).toEqual({ [A]: { pool: 'Pool A' } });
  });

  it('keeps the first pool for an address two pools list', () => {
    expect(buildPoolAddressMap([{ name: 'Pool A', addresses: [A] }, { name: 'Pool B', addresses: [A] }], [])).toEqual({ [A]: { pool: 'Pool A' } });
  });
});

describe('learnPoolAddresses', () => {
  const L = 'bc1qllllllllllllllllllllllllllllllllllll2';    // paid only by Pool C's blocks
  const blocks = (pool: string | null, n: number, addresses: string[], tagged = true) => Array.from({ length: n }, () => ({ pool, tagged, addresses }));

  it('learns an address every paying block names one pool for, from the minimum count', () => {
    expect(learnPoolAddresses(MAP, blocks('Pool C', 3, [L]), [])[L]).toEqual({ pool: 'Pool C', blocks: 3 });
    expect(learnPoolAddresses(MAP, blocks('Pool C', 2, [L]), [])[L]).toBeUndefined();
  });

  it('learns from tag-named blocks only; address-named ones count nothing but can rule out', () => {
    expect(learnPoolAddresses(MAP, blocks('Pool C', 5, [L], false), [])[L]).toBeUndefined();
    expect(learnPoolAddresses(MAP, [...blocks('Pool C', 3, [L]), ...blocks('Pool C', 5, [L], false)], [])[L]).toEqual({ pool: 'Pool C', blocks: 3 });
    expect(learnPoolAddresses(MAP, [...blocks('Pool C', 5, [L]), ...blocks('Pool D', 1, [L], false)], [])[L]).toBeUndefined();
  });

  it('counts a block paying an address twice once', () => {
    expect(learnPoolAddresses(MAP, blocks('Pool C', 3, [L, L]), [])[L]).toEqual({ pool: 'Pool C', blocks: 3 });
  });

  it('leaves out an address two pools, or a block naming no pool, pay', () => {
    expect(learnPoolAddresses(MAP, [...blocks('Pool C', 30, [L]), ...blocks('Pool D', 1, [L])], [])[L]).toBeUndefined();
    expect(learnPoolAddresses(MAP, [...blocks(null, 1, [L]), ...blocks('Pool C', 30, [L])], [])[L]).toBeUndefined();
  });

  it('never re-learns a listed address', () => {
    expect(learnPoolAddresses(MAP, blocks('Pool C', 5, [A]), [])[A]).toEqual({ pool: 'Pool A' });
  });

  it("never learns an excluded pool's name, nor an address its blocks pay", () => {
    expect(learnPoolAddresses(MAP, blocks('excluded POOL', 5, [L]), ['Excluded Pool'])[L]).toBeUndefined();
    expect(learnPoolAddresses(MAP, [...blocks('Pool C', 5, [L]), ...blocks('Excluded Pool', 1, [L])], ['Excluded Pool'])[L]).toBeUndefined();
  });

  it('labels learned addresses like listed ones; the tooltip line says it was learned', () => {
    const map = learnPoolAddresses(MAP, blocks('Pool C', 4, [L]), []);
    expect(outputsLabel([out(L), out(A)], map)).toBe('Pool C | Pool A');
    expect(poolLine(poolForAddress(L, map))).toBe('Pool C (learned from 4 blocks)');
    expect(poolLine(poolForAddress(A, map))).toBe('Pool A');
    expect(poolLine(null)).toBeNull();
  });
});

describe('outputsLabel', () => {
  it('names a known address, shortens an unknown one', () => {
    expect(outputsLabel([out(A)], MAP)).toBe('Pool A');
    expect(outputsLabel([out(U)], MAP)).toBe('1Uuuuu…uuu7');
  });

  it('lists several pools in output order, each once', () => {
    expect(outputsLabel([out(B), out(U), out(A), out(B)], MAP)).toBe('Pool B | 1Uuuuu…uuu7 | Pool A');
  });

  it('skips outputs without an address (OP_RETURN, witness commitment)', () => {
    expect(outputsLabel([out(A), out(undefined, 0), out('nulldata', 0)], MAP)).toBe('Pool A');
    expect(outputsLabel([out(undefined, 0)], MAP)).toBe('N/A');
    expect(outputsLabel([], MAP)).toBe('N/A');
    expect(outputsLabel(undefined, MAP)).toBe('N/A');
  });

  it("shows an excluded pool's address short, never its name", () => {
    expect(outputsLabel([out(X)], MAP)).toBe('bc1qxx…xxx9');
  });

  it('shows short addresses until the map has loaded, then names', () => {
    const outputs = [out(A)];
    expect(outputsLabel(outputs, null)).toBe('bc1qaa…aaaa');
    expect(outputsLabel(outputs, MAP)).toBe('Pool A');
  });

  it('does not treat object keys as addresses', () => {
    expect(poolForAddress('constructor', MAP)).toBeNull();
    expect(outputsLabel([out('toString')], MAP)).toBe('toString');
  });

  it('shortAddress keeps short strings whole', () => {
    expect(shortAddress('abc')).toBe('abc');
  });
});
