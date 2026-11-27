import { describe, expect, test } from 'vitest';
import { pinnedItems } from '../navigationItems';
import { catalog } from '@/visuals/catalog';

describe('navigation', () => {
  test('pins Table, Timing, Sankey and Forks in the top bar', () => {
    expect(pinnedItems.map(i => [i.title, i.href])).toEqual([
      ['Table', '/'], ['Timing', '/timing'], ['Sankey', '/sankey'], ['Forks', '/forks'],
    ]);
  });

  test('lists every visual in the menu, lab ones too (Pool clocks)', () => {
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
