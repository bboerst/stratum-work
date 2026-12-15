-- migrate:up
-- Coinbase value at block arrival (docs/methodology.md, "Fee revenue"; the /v/fee-revenue visual): per node (feed, pool
-- paid) and height h, the total output value (subsidy + fees, sats) of the node's last counted template received
-- before the active chain's block at h arrived (blocks.seen_at), and when that template was received. What every
-- operator would have been paid had its current work found that block: compared across operators at read time, never
-- here. Kept by backend/template_sets.py with the other per-height counts, over the same templates (non-empty, inside
-- h's window, on the Bitcoin block at h - 1).
-- NULL when there is nothing to compare: the block at h has no arrival time (none before height 976,000), the node's
-- templates came only through kind 'vpn' sources (timing_source(): their receive times include a tunnel), none
-- arrived before the block, or that template's coinbase doesn't parse. Rows filled before this migration have NULL
-- until their heights are filled again (python -m template_sets --backfill).
-- Not in the public dataset (backend/dataset_export.py lists its columns).
ALTER TABLE template_set_feeds ADD COLUMN value_at_block bigint, ADD COLUMN value_at_block_received timestamptz;
COMMENT ON COLUMN template_set_feeds.value_at_block IS
    'Coinbase output total (sats) of the node''s last counted template from a timeable source received before the active chain''s block at this height arrived; NULL when none, no arrival time, or unparsable.';
COMMENT ON COLUMN template_set_feeds.value_at_block_received IS
    'When that template was received (NULL with value_at_block).';

-- migrate:down
ALTER TABLE template_set_feeds DROP COLUMN value_at_block_received, DROP COLUMN value_at_block;
