/**
 * The reads behind /api/fee-revenue (lib/feeRevenue.ts derives it): over the last `n` counted heights (template_set_heights), the
 * blocks' arrival times, every node's coinbase value at its height's block (template_set_feeds.value_at_block, kept by
 * backend/template_sets.py), and the epochs' node and pair rows for grouping into template providers (the shared
 * cached read in lib/db/template-providers.ts). Excluded pools count, as on the Template providers page: they are
 * hidden from live work only (docs/methodology.md, "Pools excluded from the live site").
 */
import { getPgPool } from './pg';
import { getEpochGroupInputs } from './template-providers';
import { EPOCH_BLOCKS } from '../templateProviders';
import type { FeeRevenueInputs } from '../feeRevenue';

export async function getFeeRevenueInputs(n: number): Promise<FeeRevenueInputs | null> {
  const pool = getPgPool();
  // the window ends at the highest counted height: a height is counted once its receive window has closed, about
  // 2 hours (~12 blocks) after its block, so the newest blocks aren't in yet
  const { rows: [tip] } = await pool.query<{ tip: number | null }>('SELECT max(height) AS tip FROM template_set_heights');
  if (tip?.tip === null || tip?.tip === undefined) return null;
  const to = Number(tip.tip);
  const from = Math.max(0, to - n + 1);
  const epochs: number[] = [];
  for (let e = Math.floor(from / EPOCH_BLOCKS); e <= Math.floor(to / EPOCH_BLOCKS); e++) epochs.push(e);
  // a window starting in a new epoch's first blocks (not counted yet) is grouped with the epoch before
  if (epochs[0] > 0) epochs.unshift(epochs[0] - 1);
  const [blocks, values, groups, names] = await Promise.all([
    pool.query<{ height: number; seen_ms: string }>(
      `SELECT height, (extract(epoch FROM seen_at) * 1000)::bigint AS seen_ms
         FROM blocks_best WHERE height BETWEEN $1 AND $2 AND seen_at IS NOT NULL`, [from, to]),
    pool.query<{ height: number; feed: string; pool_id: number | null; value: string; received_ms: string }>(
      `SELECT height, feed, pool_id, value_at_block AS value,
              (extract(epoch FROM value_at_block_received) * 1000)::bigint AS received_ms
         FROM template_set_feeds WHERE height BETWEEN $1 AND $2 AND value_at_block IS NOT NULL`, [from, to]),
    getEpochGroupInputs(epochs, []),
    pool.query<{ id: number; name: string }>('SELECT id, name FROM pools'),
  ]);
  return {
    from_height: from,
    to_height: to,
    blocks: blocks.rows.map(r => ({ height: Number(r.height), seen_ms: Number(r.seen_ms) })),
    values: values.rows.map(r => ({ height: Number(r.height), feed: r.feed, pool_id: r.pool_id === null ? null : Number(r.pool_id),
      value: Number(r.value), received_ms: Number(r.received_ms) })),
    nodes: groups.nodes, pairs: groups.pairs, counted: groups.counted,
    poolNames: new Map(names.rows.map(r => [Number(r.id), String(r.name)])),
  };
}
