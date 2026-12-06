/**
 * Inputs for the template-provider evidence tests (lib/providersEvidence.ts, lib/providersGuide.ts): a small epoch
 * with one of each case, and one the size of production's (about 30 feeds, 45 nodes, every pair of large nodes with a
 * few sets in common) for the size limits. Made-up names, as in the glossary: the feed "PoolA", the pool "Pool A".
 */
import { EPOCH_BLOCKS, type BlockRow, type NodeRow, type PairRow } from '../templateProviders';
import type { EvidenceInputs } from '../providersEvidence';

export const E = 484;
export const FIRST = E * EPOCH_BLOCKS;
const T0 = Date.UTC(2026, 10, 14);


/**
 * One of each case:
 *   provider of three feeds   PoolA, FrontOne and FrontTwo all pay Pool A; FrontOne and FrontTwo are joined through
 *                             PoolA (60% directly)
 *   two pools, one provider   PoolB pays Pool B, PoolC pays Pool C
 *   a proxy apart from the    FrontD pays Pool D with more sets than PoolD does, so Pool D's blocks count for FrontD's
 *   pool's own feed           provider; the two overlap in part (25%)
 *   one pool, two names       Kpool pays "Solo K" and no other feed does
 *   small nodes               PoolE's unidentified node (3 sets), and 12 of PoolE's sets paying Pool A (PoolA's sets)
 *   blocks                    miner-built (a creator), a pool not on our feeds, an unidentified one
 */
export function smallEpoch(o: { heights?: number; blocks?: number; epoch?: number } = {}): EvidenceInputs {
  const epoch = o.epoch ?? E, first = epoch * EPOCH_BLOCKS;
  const node = (feed: string, pool_id: number | null, sets: number, templates = sets * 3): NodeRow => ({ epoch, feed, pool_id, sets, templates });
  const pair = (a: [string, number | null], b: [string, number | null], shared: number): PairRow =>
    ({ epoch, feed_a: a[0], pool_a: a[1], feed_b: b[0], pool_b: b[1], shared });
  const block = (i: number, pool_id: number | null, pool: string | null, creator: string | null = null): BlockRow =>
    ({ height: first + i, pool_id, pool, creator, time_ms: T0 + (first - FIRST + i) * 600_000 });
  const poolNames = new Map([[1, 'Pool A'], [2, 'Pool B'], [3, 'Pool C'], [4, 'Pool D'], [5, 'Pool E'], [6, 'Solo K'], [7, 'Pool Z']]);
  const nodes = [
    node('PoolA', 1, 1000), node('FrontOne', 1, 500), node('FrontTwo', 1, 400),
    node('PoolB', 2, 800), node('PoolC', 3, 600),
    node('FrontD', 4, 900), node('PoolD', 4, 700),
    node('Kpool', 6, 300),
    node('PoolE', 5, 650), node('PoolE', null, 3), node('PoolE', 1, 12),
  ];
  const pairs = [
    pair(['PoolA', 1], ['FrontOne', 1], 490), pair(['PoolA', 1], ['FrontTwo', 1], 396), pair(['FrontOne', 1], ['FrontTwo', 1], 240),
    pair(['PoolB', 2], ['PoolC', 3], 597),
    pair(['FrontD', 4], ['PoolD', 4], 175),
    pair(['PoolA', 1], ['PoolE', 1], 12), pair(['FrontOne', 1], ['PoolE', 1], 6),
    pair(['PoolA', 1], ['PoolB', 2], 4), pair(['PoolE', 5], ['PoolB', 2], 2), pair(['PoolE', 5], ['PoolE', null], 3),
    pair(['Kpool', 6], ['PoolC', 3], 0),
  ];
  const n = o.blocks ?? EPOCH_BLOCKS;
  const blocks = Array.from({ length: n }, (_, i): BlockRow => {
    const k = i % 20;
    if (k < 6) return block(i, 1, 'Pool A');
    if (k < 9) return block(i, 2, 'Pool B');
    if (k < 11) return block(i, 3, 'Pool C');
    if (k < 15) return block(i, 4, 'Pool D');
    if (k < 17) return block(i, 5, 'Pool E');
    if (k === 17) return block(i, 5, 'Pool E', 'a-miner');
    if (k === 18) return block(i, 7, 'Pool Z');
    return block(i, null, null);
  });
  return { epoch, heights: o.heights ?? EPOCH_BLOCKS, nodes, pairs, blocks, poolNames, tip_height: FIRST + 3000, generated_at: Date.UTC(2026, 11, 6, 14, 3) };
}

/**
 * An epoch the size of production's: `feeds` feeds, each paying its own pool, the first six under two providers of
 * three; every third feed with an unidentified node and every fifth with a small node paying the first pool; every
 * pair of nodes with at least one set in common (the worst case for the pair list).
 */
export function largeEpoch(feeds = 30, epoch = E): EvidenceInputs {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const poolNames = new Map<number, string>();
  const nodes: NodeRow[] = [];
  for (let i = 0; i < feeds; i++) {
    const letters = String.fromCharCode(65 + (i % 26)) + (i >= 26 ? 'x' : '');
    poolNames.set(i + 1, `Pool ${letters} Mining`);
    const feed = `Pool${letters}Mining`;
    nodes.push({ epoch, feed, pool_id: i < 3 ? 1 : i < 6 ? 4 : i + 1, sets: 18_000 + rnd(6000), templates: 60_000 + rnd(30_000) });
    if (i % 3 === 0) nodes.push({ epoch, feed, pool_id: null, sets: 20 + rnd(200), templates: 300 + rnd(300) });
    if (i % 5 === 4) nodes.push({ epoch, feed, pool_id: 1, sets: 6 + rnd(40), templates: 50 + rnd(50) });
  }
  const pairs: PairRow[] = [];
  const group = (n: NodeRow) => (n.pool_id === 1 && n.sets > 10_000 ? 'a' : n.pool_id === 4 ? 'b' : null);
  for (let a = 0; a < nodes.length; a++) {
    for (let b = a + 1; b < nodes.length; b++) {
      const x = nodes[a], y = nodes[b], small = Math.min(x.sets, y.sets);
      const same = group(x) !== null && group(x) === group(y);
      const shared = same ? small - rnd(200) : 1 + rnd(Math.max(1, Math.floor(small * 0.004)));
      pairs.push({ epoch, feed_a: x.feed, pool_a: x.pool_id, feed_b: y.feed, pool_b: y.pool_id, shared });
    }
  }
  const first = epoch * EPOCH_BLOCKS;
  const blocks = Array.from({ length: EPOCH_BLOCKS }, (_, i): BlockRow => {
    const p = 1 + rnd(feeds + 1);
    return { height: first + i, pool_id: p > feeds ? null : p, pool: p > feeds ? null : poolNames.get(p)!, creator: i % 40 === 0 ? `miner-${i % 7}` : null, time_ms: T0 + i * 600_000 };
  });
  return { epoch, heights: EPOCH_BLOCKS, nodes, pairs, blocks, poolNames, tip_height: first + 3000, generated_at: Date.UTC(2026, 11, 6, 14, 3) };
}
