-- migrate:up
-- Stale-block coinbase and merkle branches, and matching stale blocks to templates (stratum-work#463).
--
-- Exact same representation as blocks (20261118000005_block_coinbase_branches.sql):
--   merkle_branches : the coinbase's merkle path (siblings, Stratum order, 32 bytes each, INTERNAL byte order);
--                     NULL for header-only stale blocks or not yet backfilled; empty bytea ('\x') for an empty block.
--   coinbase_txid   : INTERNAL byte order (the bytes as hashed; RPC displays it reversed).
--   coinbase_tx     : the coinbase transaction, witness stripped.
ALTER TABLE stale_blocks
    ADD COLUMN merkle_branches bytea CHECK (length(merkle_branches) % 32 = 0),
    ADD COLUMN coinbase_txid   bytea CHECK (length(coinbase_txid) = 32),
    ADD COLUMN coinbase_tx     bytea;

COMMENT ON COLUMN stale_blocks.merkle_branches IS
    'The stale block''s coinbase merkle path (siblings, 32 bytes each, internal byte order); NULL when header-only or not yet filled (#463).';
COMMENT ON COLUMN stale_blocks.coinbase_txid IS
    'The stale block''s coinbase txid in internal byte order; NULL when header-only or not yet filled (#463).';
COMMENT ON COLUMN stale_blocks.coinbase_tx IS
    'The stale block''s witness-stripped coinbase transaction; NULL when header-only or not yet filled (#463).';

-- Backfill any stale block that was previously stored in blocks and already has its branches/coinbase there.
UPDATE stale_blocks s
   SET merkle_branches = COALESCE(s.merkle_branches, b.merkle_branches),
       coinbase_txid   = COALESCE(s.coinbase_txid,   b.coinbase_txid),
       coinbase_tx     = COALESCE(s.coinbase_tx,     b.coinbase_tx)
  FROM blocks b
 WHERE b.block_hash = s.block_hash
   AND (b.merkle_branches IS NOT NULL OR b.coinbase_txid IS NOT NULL OR b.coinbase_tx IS NOT NULL);

-- Companion to block_template_matches(h_from, h_to) for currently-stale blocks (stale_blocks.reorged_in_at IS NULL).
-- Kept separate from block_template_matches() so active-chain reads (blocks_best) can never double-count stale blocks.
-- Applies the exact same match rule as block_template_matches(): exact merkle_branches equality for full_match,
-- leading branch prefix depth, and coinbase_prefix / coinbase_suffix / coinbase_layout checks.
CREATE FUNCTION stale_block_template_matches(h_from integer, h_to integer)
RETURNS TABLE (height integer, block_hash text, block_pool text, source_id smallint, pool text, site text, replica text,
               job_id text, first_received timestamptz, n_rows bigint, branches integer, match_depth integer,
               full_match boolean, coinbase_prefix boolean, coinbase_suffix boolean, coinbase_layout boolean)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    t_from timestamptz;
    t_to   timestamptz;
BEGIN
    IF h_to < h_from OR h_to - h_from > 1000 THEN
        RAISE EXCEPTION 'stale_block_template_matches: at most 1000 heights (got % .. %)', h_from, h_to;
    END IF;
    -- templates for h arrive after block h-1 and before h (header times can be ~2 h off): pad generously
    SELECT min(x.t) - interval '6 hours', max(x.t) + interval '6 hours'
      INTO t_from, t_to
      FROM (
          SELECT b.block_time AS t FROM blocks b WHERE b.height BETWEEN h_from - 1 AND h_to
          UNION ALL
          SELECT s.block_time AS t FROM stale_blocks s
           WHERE s.height BETWEEN h_from - 1 AND h_to AND s.reorged_in_at IS NULL
      ) x;
    IF t_from IS NULL THEN
        RETURN;
    END IF;
    RETURN QUERY EXECUTE format($q$
        WITH blk AS (
            SELECT s.height, s.block_hash,
                   COALESCE(s.mining_pool->>'name', b.mining_pool->>'name') AS block_pool,
                   COALESCE(s.merkle_branches, b.merkle_branches) AS bmb,
                   COALESCE(s.coinbase_tx, b.coinbase_tx) AS coinbase_tx
              FROM stale_blocks s
              LEFT JOIN blocks b ON b.block_hash = s.block_hash
             WHERE s.height BETWEEN %1$s AND %2$s
               AND s.reorged_in_at IS NULL
               AND COALESCE(s.merkle_branches, b.merkle_branches) IS NOT NULL
        ), sets AS (
            SELECT t.height, t.merkle_branches AS tmb FROM templates t
            WHERE t.height BETWEEN %1$s AND %2$s AND t.received_at >= %3$L AND t.received_at < %4$L
            GROUP BY 1, 2
        ), depth AS (
            SELECT s.height, s.tmb, blk.block_hash,
                   coalesce((SELECT min(i) FROM generate_series(0, least(length(s.tmb), length(blk.bmb)) / 32 - 1) i
                             WHERE substring(s.tmb FROM i * 32 + 1 FOR 32) <> substring(blk.bmb FROM i * 32 + 1 FOR 32)),
                            least(length(s.tmb), length(blk.bmb)) / 32) AS d,
                   s.tmb = blk.bmb AS full_match
            FROM sets s JOIN blk USING (height)
        )
        SELECT t.height, encode(blk.block_hash, 'hex') AS block_hash, blk.block_pool, t.source_id, src.name, src.site,
               src.replica, min(t.job_id), min(t.received_at), count(*), (length(t.merkle_branches) / 32)::integer,
               depth.d::integer, depth.full_match,
               bool_or(substring(blk.coinbase_tx FROM 1 FOR length(t.coinbase1)) = t.coinbase1),
               bool_or(substring(blk.coinbase_tx FROM length(blk.coinbase_tx) - length(t.coinbase2) + 1) = t.coinbase2),
               bool_or(length(blk.coinbase_tx) - length(t.coinbase1) - length(t.coinbase2)
                       = length(t.extranonce1) + t.extranonce2_length)
        FROM templates t
        JOIN depth ON depth.height = t.height AND depth.tmb = t.merkle_branches
        JOIN blk ON blk.height = t.height AND blk.block_hash = depth.block_hash
        JOIN sources src ON src.id = t.source_id
        WHERE t.height BETWEEN %1$s AND %2$s AND t.received_at >= %3$L AND t.received_at < %4$L
          AND (depth.d >= 1 OR depth.full_match)
        GROUP BY t.height, blk.block_hash, blk.block_pool, t.source_id, src.name, src.site, src.replica,
                 t.merkle_branches, depth.d, depth.full_match
        ORDER BY t.height, depth.full_match DESC, depth.d DESC, min(t.received_at)
    $q$, h_from, h_to, t_from, t_to);
END $$;

REVOKE EXECUTE ON FUNCTION stale_block_template_matches(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stale_block_template_matches(integer, integer) TO stratum_backend, stratum_web;

-- migrate:down
DROP FUNCTION IF EXISTS stale_block_template_matches(integer, integer);
ALTER TABLE stale_blocks
    DROP COLUMN coinbase_tx,
    DROP COLUMN coinbase_txid,
    DROP COLUMN merkle_branches;
