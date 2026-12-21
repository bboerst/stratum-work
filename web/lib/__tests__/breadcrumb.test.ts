import { describe, expect, test } from 'vitest';
import { breadcrumbFor } from '../breadcrumb';

// The redesign's top bar names where a page sits (#438): nothing on Home, Visuals / <view> elsewhere.
describe('breadcrumbFor', () => {
  const labels = (p: string) => breadcrumbFor(p).map(c => c.label);

  test('Home has no breadcrumb', () => {
    expect(breadcrumbFor('/')).toEqual([]);
  });

  test('a catalog page: Visuals (opens the menu) / its title, unlinked', () => {
    expect(breadcrumbFor('/table')).toEqual([{ label: 'Visuals', href: 'visuals' }, { label: 'Table' }]);
    expect(breadcrumbFor('/forks')).toEqual([{ label: 'Visuals', href: 'visuals' }, { label: 'Forks' }]);
    expect(labels('/providers')).toEqual(['Visuals', 'Template providers']);
    expect(labels('/timing')).toEqual(['Visuals', 'Timing']);
    expect(labels('/v/pool-clocks')).toEqual(['Visuals', 'Pool clocks']);
  });

  test('a sub-page links back to its view and shows a height with separators', () => {
    expect(breadcrumbFor('/forks/978000')).toEqual([
      { label: 'Visuals', href: 'visuals' },
      { label: 'Forks', href: '/forks' },
      { label: '978,000' },
    ]);
    expect(breadcrumbFor('/forks/978000/race')).toEqual([
      { label: 'Visuals', href: 'visuals' },
      { label: 'Forks', href: '/forks' },
      { label: '978,000', href: '/forks/978000' },
      { label: 'race' },
    ]);
    expect(labels('/providers/977760')).toEqual(['Visuals', 'Template providers', '977,760']);
  });

  test('a past block and a pool\'s templates sit under Home', () => {
    expect(breadcrumbFor('/height/979214')).toEqual([{ label: 'Blocks', href: '/' }, { label: '979,214' }]);
    expect(breadcrumbFor('/template/Some%20Pool')).toEqual([{ label: 'Templates', href: '/' }, { label: 'Some Pool' }]);
  });

  test('unlisted pages are named, never left blank', () => {
    expect(labels('/v')).toEqual(['All visuals']);
    expect(labels('/infra')).toEqual(['Infra']);
    expect(labels('/forks/')).toEqual(['Visuals', 'Forks']);
  });
});
