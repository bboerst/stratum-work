/**
 * Server-side template-provider credit for a single height's blocks (both active-chain and stale, #463), sharing the
 * exact (feed, pool paid) node-credit rule of /api/block-providers (lib/blockProviders.ts, #524).
 */
import { getHeightCreditRows } from './db/block-providers';
import {
  EPOCH_BLOCKS, blockBuilderCredit, creditBlocks, type BlockBuilderCredit, type EpochProviders,
} from './blockProviders';
import { getEpochEvidence } from './providersEvidence';

async function epochProviders(epoch: number): Promise<EpochProviders | null> {
  const e = await getEpochEvidence(epoch);
  if (!e) return null;
  const paid = new Set<string>();
  for (const n of e.nodes) if (n.pool) paid.add(n.pool);
  return { epoch, providers: e.providers, paid, nodes: e.nodes, sets_min: e.sets_min };
}

/**
 * Template-provider credits for every stored block at `height` (active-chain and currently-stale), keyed by display-order
 * block hash. `excludePools`: feeds to leave out (POOL_BLACKLIST when `height` is above our tip or tip is unknown).
 */
export async function getHeightBlockCredits(
  height: number,
  excludePools: readonly string[] = [],
): Promise<Map<string, BlockBuilderCredit>> {
  const rows = await getHeightCreditRows(height, excludePools);
  if (rows.length === 0) return new Map();
  const own = Math.floor(height / EPOCH_BLOCKS);
  const epochs = new Map<number, EpochProviders | null>();
  const cur = await epochProviders(own);
  epochs.set(own, cur);
  if (!cur && own > 0) epochs.set(own - 1, await epochProviders(own - 1));
  const credited = creditBlocks(rows, epochs);
  const out = new Map<string, BlockBuilderCredit>();
  for (let i = 0; i < rows.length; i++) {
    out.set(rows[i].hash, blockBuilderCredit(credited[i], { fullBlock: rows[i].full_block }));
  }
  return out;
}
