import { describe, expect, it } from 'vitest';
import { boxesPath, columnAt, indexAt, pathsByKey } from '../svgBands';

describe('boxesPath', () => {
  it('draws each box as a closed rectangle', () => {
    expect(boxesPath([{ x: 1, y: 2, w: 3, h: 4 }])).toBe('M1 2h3v4h-3z');
  });
  it('skips empty boxes', () => {
    expect(boxesPath([{ x: 0, y: 0, w: 0, h: 4 }, { x: 0, y: 0, w: 2, h: 0 }])).toBe('');
  });
  it('merges a box that continues the one before it', () => {
    expect(boxesPath([{ x: 0, y: 5, w: 2.5, h: 3 }, { x: 2.5, y: 5, w: 1.5, h: 3 }])).toBe('M0 5h4v3h-4z');
  });
  it('merges overlapping neighbours to their union', () => {
    expect(boxesPath([{ x: 0, y: 0, w: 3, h: 1 }, { x: 1, y: 0, w: 0.5, h: 1 }])).toBe('M0 0h3v1h-3z');
  });
  it('keeps boxes apart when y, height or position differ', () => {
    const d = boxesPath([{ x: 0, y: 0, w: 1, h: 1 }, { x: 1, y: 0, w: 1, h: 2 }, { x: 3, y: 0, w: 1, h: 2 }]);
    expect(d).toBe('M0 0h1v1h-1zM1 0h1v2h-1zM3 0h1v2h-1z');
  });
  it('rounds to 1/1000 px', () => {
    expect(boxesPath([{ x: 1 / 3, y: 0, w: 2 / 3, h: 1 }])).toBe('M0.333 0h0.667v1h-0.667z');
  });
});

describe('pathsByKey', () => {
  it('groups by key in first-seen order', () => {
    const m = pathsByKey([
      { key: 'b', box: { x: 0, y: 0, w: 1, h: 1 } },
      { key: 'a', box: { x: 0, y: 1, w: 1, h: 1 } },
      { key: 'b', box: { x: 2, y: 0, w: 1, h: 1 } },
    ]);
    expect([...m.keys()]).toEqual(['b', 'a']);
    expect(m.get('b')).toBe('M0 0h1v1h-1zM2 0h1v1h-1z');
  });
});

describe('indexAt', () => {
  const starts = [0, 10, 20];
  it('finds the last start at or before x', () => {
    expect(indexAt(starts, -1)).toBe(-1);
    expect(indexAt(starts, 0)).toBe(0);
    expect(indexAt(starts, 15)).toBe(1);
    expect(indexAt(starts, 20)).toBe(2);
    expect(indexAt(starts, 99)).toBe(2);
    expect(indexAt([], 5)).toBe(-1);
  });
});

describe('columnAt', () => {
  // columns 10 wide, 2 apart, from 30: [30,40] [42,52] [54,64]
  it('finds a column, and no column in a gap', () => {
    expect(columnAt(29, 30, 10, 2, 3)).toBe(-1);
    expect(columnAt(30, 30, 10, 2, 3)).toBe(0);
    expect(columnAt(41, 30, 10, 2, 3)).toBe(-1);
    expect(columnAt(45, 30, 10, 2, 3)).toBe(1);
    expect(columnAt(64, 30, 10, 2, 3)).toBe(2);
    expect(columnAt(66, 30, 10, 2, 3)).toBe(-1);
  });
  it('gives each column half of the gaps beside it when asked', () => {
    expect(columnAt(29.5, 30, 10, 2, 3, true)).toBe(0);
    expect(columnAt(40.9, 30, 10, 2, 3, true)).toBe(0);
    expect(columnAt(41.1, 30, 10, 2, 3, true)).toBe(1);
    expect(columnAt(65.5, 30, 10, 2, 3, true)).toBe(-1);
    expect(columnAt(5, 30, 10, 2, 0, true)).toBe(-1);
  });
});
