/**
 * Synthetic template-provider inputs for the Template providers page's tests: three difficulty epochs (two full, the
 * current one so far) with made-up feeds and pools, run through the real derivation (lib/templateProviders.ts), so the
 * page's model is tested on the API's own shape.
 *
 *   epoch E      one provider serves feed-a, feed-b and feed-b2 and pays Pool A and Pool B; feed-c has its own. Pool D
 *                isn't on our feeds; some blocks are unidentified; some are miner-built (one creator named by an address)
 *   epoch E + 1  feed-a no longer matches feed-b: three providers
 *   epoch E + 2  the current epoch, 300 blocks so far, grouped as E
 */
import { deriveTemplateProviders, EPOCH_BLOCKS, type BlockRow, type NodeRow, type PairRow, type ProviderInputs, type TemplateProviders } from '../templateProviders';

export const E = 450;
export const FIRST = E * EPOCH_BLOCKS;
export const TIP = (E + 2) * EPOCH_BLOCKS + 299;
export const ADDRESS_NAME = 'bc1qexampleexampleexampleexampleexample0';
const A = 1, B = 2, C = 3, D = 4;

const nodes = (epoch: number): NodeRow[] => [
  { epoch, feed: 'feed-a', pool_id: A, sets: 100, templates: 100 }, { epoch, feed: 'feed-b', pool_id: B, sets: 100, templates: 100 },
  { epoch, feed: 'feed-b2', pool_id: B, sets: 50, templates: 50 }, { epoch, feed: 'feed-c', pool_id: C, sets: 100, templates: 100 },
];
const pairs = (epoch: number, ab: number): PairRow[] => [
  { epoch, feed_a: 'feed-a', pool_a: A, feed_b: 'feed-b', pool_b: B, shared: ab },
  { epoch, feed_a: 'feed-b', pool_a: B, feed_b: 'feed-b2', pool_b: B, shared: 50 },
];
const NAMES: Record<number, string> = { [A]: 'Pool A', [B]: 'Pool B', [C]: 'Pool C', [D]: 'Pool D' };
function blocks(epoch: number, spec: [pool: number | null, count: number, creator?: string][]): BlockRow[] {
  const out: BlockRow[] = [];
  let h = epoch * EPOCH_BLOCKS;
  for (const [pool, count, creator] of spec) {
    for (let i = 0; i < count; i++, h++) {
      out.push({ height: h, pool_id: pool, pool: pool === null ? null : NAMES[pool], creator: creator ?? null, time_ms: Date.UTC(2026, 0, 1) + (h - FIRST) * 600_000 });
    }
  }
  return out;
}

export const inputs = (): ProviderInputs => ({
  counted: [{ epoch: E, heights: 2016 }, { epoch: E + 1, heights: 2016 }, { epoch: E + 2, heights: 288 }],
  nodes: [...nodes(E), ...nodes(E + 1), ...nodes(E + 2)],
  pairs: [...pairs(E, 90), ...pairs(E + 1, 10), ...pairs(E + 2, 90)],
  blocks: [
    ...blocks(E, [[A, 1000], [B, 500], [C, 400], [D, 60], [null, 16], [C, 30, 'Miner X'], [C, 10, ADDRESS_NAME]]),
    ...blocks(E + 1, [[A, 1008], [B, 504], [C, 504]]),
    ...blocks(E + 2, [[A, 150], [B, 90], [C, 60]]),
  ],
  poolNames: new Map(Object.entries(NAMES).map(([id, name]) => [Number(id), name])),
});

export const summary = (): TemplateProviders => deriveTemplateProviders(inputs())!;
