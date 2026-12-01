import { describe, expect, it } from 'vitest';
import { buildPoolAddressMap, outputsLabel, poolForAddress, shortAddress } from '../poolAddresses';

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
    expect(MAP).toEqual({ [A]: 'Pool A', [B]: 'Pool B' });
  });

  it('leaves excluded pools out (case-insensitive), with any address they list', () => {
    expect(Object.values(MAP)).not.toContain('Excluded Pool');
    const shared = buildPoolAddressMap([{ name: 'Pool A', addresses: [A, X] }, ...POOLS.slice(2)], ['Excluded Pool']);
    expect(shared).toEqual({ [A]: 'Pool A' });
  });

  it('keeps the first pool for an address two pools list', () => {
    expect(buildPoolAddressMap([{ name: 'Pool A', addresses: [A] }, { name: 'Pool B', addresses: [A] }], [])).toEqual({ [A]: 'Pool A' });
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

  it('shows short addresses until the map has loaded, then names (no stale cache)', () => {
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
