-- stale_block_template_matches (stratum-work#463) on synthetic active + stale blocks at the same height:
-- verifies exact match, coinbase fit, partial depth, empty stale block, header-only stale block, reorged-in exclusion,
-- fallback to blocks.merkle_branches, and strict disjointness from block_template_matches().
INSERT INTO sources (name, site, replica) VALUES
  ('StaleWinner','s','0'), ('StaleWinner','s','1'), ('StaleSharer','s','0'), ('ActiveWinner','s','0'), ('StalePartial','s','0');

-- Active-chain winner at 975601 and a stale competitor at the same height 975601, plus a header-only stale block at
-- 975601, an empty stale block at 975602, a reorged-in stale block at 975603, and a stale block whose branches live in
-- blocks only at 975604.
INSERT INTO blocks (block_hash, height, block_time, coinbase_script_sig, mining_pool, merkle_branches, coinbase_txid, coinbase_tx) VALUES
  -- Active winner at 975601 (branch 11..11)
  (decode('0000000000000000000000000000000000000000000000000000000000006001','hex'), 975601, now() - interval '1 hour', '\x00', '{"name": "ActiveWinner"}',
   decode(repeat('11', 32), 'hex'), decode(repeat('a1', 32), 'hex'),
   decode('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0e40e2f61637469766577696e2faabbccdd0000000000000000ffffffff0100f2052a01000000016a00000000', 'hex')),
  -- Active block at 975602
  (decode('0000000000000000000000000000000000000000000000000000000000006002','hex'), 975602, now() - interval '50 minutes', '\x00', '{"name": "ActiveWinner"}',
   decode(repeat('22', 32), 'hex'), decode(repeat('a2', 32), 'hex'), NULL),
  -- Reorged-in block at 975603 (in blocks AND stale_blocks with reorged_in_at IS NOT NULL => active chain, NOT stale)
  (decode('0000000000000000000000000000000000000000000000000000000000006003','hex'), 975603, now() - interval '40 minutes', '\x00', '{"name": "ActiveWinner"}',
   decode(repeat('33', 32), 'hex'), decode(repeat('a3', 32), 'hex'), NULL),
  -- Node stale block at 975604 whose branches/coinbase exist in blocks (stale_blocks columns NULL => COALESCE fallback)
  (decode('0000000000000000000000000000000000000000000000000000000000006004','hex'), 975604, now() - interval '30 minutes', '\x00', '{"name": "StaleWinner"}',
   decode(repeat('44', 32), 'hex'), decode(repeat('a4', 32), 'hex'), NULL);

INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce, merkle_root,
                          chaintip_status, last_status, tip_hash, fork_height, first_seen, reorged_in_at,
                          header_source, full_block, mining_pool, merkle_branches, coinbase_txid, coinbase_tx) VALUES
  -- Full stale block at 975601 (2 branches: aa..aa || bb..bb)
  (decode('0000000000000000000000000000000000000000000000000000000000007001','hex'), 975601, decode(repeat('00', 32), 'hex'),
   1, now() - interval '1 hour', 1, 1, decode(repeat('01', 32), 'hex'),
   'not-in-node', 'not-in-node', decode('0000000000000000000000000000000000000000000000000000000000007001','hex'), 975600,
   now() - interval '1 hour', NULL, 'bitcoin-data/stale-blocks', true, '{"name": "StaleWinner"}',
   decode(repeat('aa', 32) || repeat('bb', 32), 'hex'), decode(repeat('b1', 32), 'hex'),
   decode('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0e40e2f7374616c6577696e2faabbccdd0000000000000000ffffffff0100f2052a01000000016a00000000', 'hex')),
  -- Header-only stale block at 975601 (merkle_branches NULL => must produce 0 match rows)
  (decode('0000000000000000000000000000000000000000000000000000000000007009','hex'), 975601, decode(repeat('00', 32), 'hex'),
   1, now() - interval '1 hour', 1, 2, decode(repeat('09', 32), 'hex'),
   'not-in-node', 'not-in-node', decode('0000000000000000000000000000000000000000000000000000000000007009','hex'), 975600,
   now() - interval '1 hour', NULL, 'bitcoin-data/stale-blocks', false, NULL, NULL, NULL, NULL),
  -- Empty stale block at 975602
  (decode('0000000000000000000000000000000000000000000000000000000000007002','hex'), 975602, decode(repeat('00', 32), 'hex'),
   1, now() - interval '50 minutes', 1, 1, decode(repeat('02', 32), 'hex'),
   'not-in-node', 'not-in-node', decode('0000000000000000000000000000000000000000000000000000000000007002','hex'), 975601,
   now() - interval '50 minutes', NULL, 'bitcoin-data/stale-blocks', true, '{"name": "StaleWinner"}', '\x', decode(repeat('b2', 32), 'hex'), NULL),
  -- Reorged-in block at 975603 (reorged_in_at IS NOT NULL => excluded from stale_block_template_matches)
  (decode('0000000000000000000000000000000000000000000000000000000000006003','hex'), 975603, decode(repeat('00', 32), 'hex'),
   1, now() - interval '40 minutes', 1, 1, decode(repeat('03', 32), 'hex'),
   'valid-fork', 'active', decode('0000000000000000000000000000000000000000000000000000000000006003','hex'), 975602,
   now() - interval '40 minutes', now() - interval '39 minutes', 'node', true, '{"name": "ActiveWinner"}',
   decode(repeat('33', 32), 'hex'), decode(repeat('a3', 32), 'hex'), NULL),
  -- Stale block at 975604 whose branches live in blocks only
  (decode('0000000000000000000000000000000000000000000000000000000000006004','hex'), 975604, decode(repeat('00', 32), 'hex'),
   1, now() - interval '30 minutes', 1, 1, decode(repeat('04', 32), 'hex'),
   'valid-fork', 'valid-fork', decode('0000000000000000000000000000000000000000000000000000000000006004','hex'), 975603,
   now() - interval '30 minutes', NULL, 'node', false, NULL, NULL, NULL, NULL);

INSERT INTO templates (source_id, received_at, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
SELECT s.id, now() - interval '61 minutes' + v.ms * interval '1 ms', v.h, v.job, '\x00', v.c1, v.c2, v.mb, 1, 1, 1, true, v.en1, 8
FROM (VALUES
  (975601, 'ActiveWinner', '0', 'aw1', 0,
   decode('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0e40e2f61637469766577696e2f','hex'),
   decode('ffffffff0100f2052a01000000016a00000000','hex'),
   decode(repeat('11', 32),'hex'), decode('01020304','hex')),
  (975601, 'StaleWinner', '0', 'sw1', 10,
   decode('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0e40e2f7374616c6577696e2f','hex'),
   decode('ffffffff0100f2052a01000000016a00000000','hex'),
   decode(repeat('aa', 32) || repeat('bb', 32),'hex'), decode('01020304','hex')),
  (975601, 'StaleSharer', '0', 'ss1', 20,
   decode('6f746865722d706f6f6c2d707265666978','hex'),
   decode('0100f2052a01000000016a00000000','hex'),
   decode(repeat('aa', 32) || repeat('bb', 32),'hex'), decode('0102','hex')),
  (975601, 'StalePartial', '0', 'sp1', 30,
   decode('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0e40e2f7374616c6577696e2f','hex'),
   decode('ffffffff0100f2052a01000000016a00000000','hex'),
   decode(repeat('aa', 32) || repeat('cc', 32),'hex'), decode('01020304','hex')),
  (975602, 'StaleWinner', '0', 'se1', 600000,
   decode('0100','hex'), decode('0200','hex'), '\x', decode('01020304','hex')),
  (975603, 'ActiveWinner', '0', 'ar1', 1200000,
   decode('0100','hex'), decode('0200','hex'), decode(repeat('33', 32),'hex'), decode('01020304','hex')),
  (975604, 'StaleWinner', '0', 'sf1', 1800000,
   decode('0100','hex'), decode('0200','hex'), decode(repeat('44', 32),'hex'), decode('01020304','hex'))
) v(h, pool, rep, job, ms, c1, c2, mb, en1) JOIN sources s ON s.name = v.pool AND s.replica = v.rep;

DO $$
DECLARE r record;
BEGIN
  -- Active-chain isolation: block_template_matches(975601, 975601) returns ONLY ActiveWinner's block 6001
  IF (SELECT array_agg(DISTINCT m.block_hash) FROM block_template_matches(975601, 975601) m)
     <> ARRAY['0000000000000000000000000000000000000000000000000000000000006001'] THEN
    RAISE EXCEPTION 'active isolation broken: %', (SELECT array_agg(m.block_hash) FROM block_template_matches(975601, 975601) m);
  END IF;

  -- Stale block full match + coinbase brackets/layout
  SELECT * INTO r FROM stale_block_template_matches(975601, 975601) m WHERE m.pool = 'StaleWinner';
  IF NOT (r.full_match AND r.match_depth = 2 AND r.branches = 2 AND r.coinbase_prefix AND r.coinbase_suffix
          AND r.coinbase_layout AND r.block_pool = 'StaleWinner'
          AND r.block_hash = '0000000000000000000000000000000000000000000000000000000000007001') THEN
    RAISE EXCEPTION 'StaleWinner: %', r;
  END IF;

  -- Sharer on stale block: full match, no coinbase fit
  SELECT * INTO r FROM stale_block_template_matches(975601, 975601) m WHERE m.pool = 'StaleSharer';
  IF NOT (r.full_match AND NOT r.coinbase_prefix AND NOT r.coinbase_layout) THEN
    RAISE EXCEPTION 'StaleSharer: %', r;
  END IF;

  -- Partial match on stale block: depth 1, not full_match
  SELECT * INTO r FROM stale_block_template_matches(975601, 975601) m WHERE m.pool = 'StalePartial';
  IF NOT (NOT r.full_match AND r.match_depth = 1) THEN
    RAISE EXCEPTION 'StalePartial: %', r;
  END IF;

  -- Header-only stale block 7009 produces 0 rows; active block 6001 never appears in stale_block_template_matches
  IF EXISTS (SELECT 1 FROM stale_block_template_matches(975601, 975601) m
              WHERE m.block_hash <> '0000000000000000000000000000000000000000000000000000000000007001') THEN
    RAISE EXCEPTION 'unexpected block in stale matches at 975601';
  END IF;

  -- Empty stale block at 975602
  IF (SELECT count(*) FROM stale_block_template_matches(975602, 975602) m WHERE m.full_match AND m.branches = 0) <> 1 THEN
    RAISE EXCEPTION 'empty stale block failed';
  END IF;

  -- Reorged-in block at 975603 is active (block_template_matches), NOT stale (stale_block_template_matches)
  IF EXISTS (SELECT 1 FROM stale_block_template_matches(975603, 975603)) THEN
    RAISE EXCEPTION 'reorged-in block appeared in stale_block_template_matches';
  END IF;
  IF (SELECT count(*) FROM block_template_matches(975603, 975603) m WHERE m.full_match) <> 1 THEN
    RAISE EXCEPTION 'reorged-in block missing from block_template_matches';
  END IF;

  -- Stale block at 975604 whose branches live in blocks only: COALESCE fallback matches it, and blocks_best excludes it
  IF EXISTS (SELECT 1 FROM block_template_matches(975604, 975604)) THEN
    RAISE EXCEPTION 'stale block 6004 appeared in block_template_matches';
  END IF;
  SELECT * INTO r FROM stale_block_template_matches(975604, 975604) m WHERE m.pool = 'StaleWinner';
  IF NOT (r.full_match AND r.block_pool = 'StaleWinner') THEN
    RAISE EXCEPTION 'fallback 6004: %', r;
  END IF;

  -- Range guard
  BEGIN PERFORM stale_block_template_matches(1, 5000); RAISE EXCEPTION 'no range guard';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT LIKE '%%at most 1000 heights%%' THEN RAISE; END IF; END;
END $$;

DELETE FROM templates WHERE height BETWEEN 975601 AND 975604;
DELETE FROM stale_blocks WHERE height BETWEEN 975601 AND 975604;
DELETE FROM blocks WHERE height BETWEEN 975601 AND 975604;
DELETE FROM sources WHERE name IN ('StaleWinner', 'StaleSharer', 'ActiveWinner', 'StalePartial');
