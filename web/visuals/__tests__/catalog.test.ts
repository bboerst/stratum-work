import { describe, expect, test } from 'vitest';
import { catalog, entryForPath } from '../catalog';

// The view switcher names the view a path belongs to (#386), and lists every visual (#338).
describe('catalog', () => {
  test('names the view for each page, its sub-paths, and the table\'s other pages', () => {
    const title = (p: string) => entryForPath(p)?.title;
    expect(title('/')).toBe('Table');
    expect(title('/height/978529')).toBe('Table');
    expect(title('/template/Some%20Pool')).toBe('Table');
    expect(title('/timing')).toBe('Timing');
    expect(title('/sankey')).toBe('Sankey');
    expect(title('/forks')).toBe('Forks');
    expect(title('/forks/978000')).toBe('Forks');
    expect(title('/v/pool-clocks')).toBe('Pool clocks');
  });

  test('names nothing for unlisted pages and lookalike paths', () => {
    for (const p of ['/infra', '/v', '/heights', '/forksx', '/tablex']) expect(entryForPath(p)).toBeUndefined();
    // /table is the Table (today's Home under the redesign, #478)
    expect(entryForPath('/table')?.id).toBe('table');
  });

  test('lists every visual, lab ones too (Pool clocks)', () => {
    expect(catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ href: '/v/pool-clocks', title: 'Pool clocks', status: 'lab' }),
    ]));
  });

  test('does not list the Infra page, or pages that were removed or renamed (all still served or redirected)', () => {
    for (const href of ['/infra', '/servers', '/latency', '/unknown-parents']) {
      expect(catalog.some(e => e.href === href)).toBe(false);
    }
    expect(catalog.some(e => e.title === 'Servers' || e.title === 'Latency')).toBe(false);
  });
});

describe("entryHref (#478)", () => {
  test("opens the Table at /table with the redesign on, at its own href otherwise", async () => {
    const { catalog, entryHref } = await import("../catalog");
    const table = catalog.find(e => e.id === "table")!;
    const timing = catalog.find(e => e.id === "timing")!;
    expect(entryHref(table, true)).toBe("/table");
    expect(entryHref(table, false)).toBe("/");
    expect(entryHref(timing, true)).toBe("/timing");
  });
});
