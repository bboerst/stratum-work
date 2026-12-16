/**
 * The coinbase transaction of each block stored at a height (#478, the redesigned Block page): its bytes as stored
 * (blocks.coinbase_tx, witness stripped) and its stored txid. A mined block's coinbase is on chain, so nothing is
 * masked. One indexed read of at most a few rows (blocks_height); a coinbase over MAX_BLOCK_COINBASE_BYTES is left out.
 */
import { getPgPool } from './pg';
import { MAX_BLOCK_COINBASE_BYTES } from '../blockCoinbase';

export interface BlockCoinbaseSql {
  block_hash: string;            // display order, as /api/block-template-matches gives it
  txid: string | null;           // display order; null: not stored
  coinbase: string | null;       // hex; null: not stored (yet: the backend fills it later) or too large
}

export async function getBlockCoinbases(height: number): Promise<BlockCoinbaseSql[]> {
  const { rows } = await getPgPool().query<BlockCoinbaseSql>(
    `SELECT encode(b.block_hash, 'hex') AS block_hash, hash_display(b.coinbase_txid) AS txid,
            CASE WHEN length(b.coinbase_tx) <= $2 THEN encode(b.coinbase_tx, 'hex') END AS coinbase
       FROM blocks_best b WHERE b.height = $1 ORDER BY b.block_hash`, [height, MAX_BLOCK_COINBASE_BYTES]);
  return rows;
}
