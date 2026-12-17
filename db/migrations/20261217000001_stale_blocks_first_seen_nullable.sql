-- migrate:up
-- stratum-work#495: a stale block from the public stale-blocks dataset that no collected template built on (or that
-- only kind 'vpn' connections built on) has no time of ours: our node never had it and no timeable connection worked
-- on it. stale_import --unbuilt stores it with first_seen NULL instead of inventing one. Rows from our node keep
-- their time (the tracker always sets it; the default stays for them).
ALTER TABLE stale_blocks ALTER COLUMN first_seen DROP NOT NULL;
COMMENT ON COLUMN stale_blocks.first_seen IS
    'When we first had evidence of the block: our node (header_source node) or the earliest template from a timeable connection built on it (an imported block). NULL: an imported block we have no time of our own for (no template, or only kind vpn connections, built on it)';

-- migrate:down
-- Refuses while a row has no time; delete those imported rows (header_source 'bitcoin-data/stale-blocks',
-- first_seen IS NULL) first.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM stale_blocks WHERE first_seen IS NULL) THEN
        RAISE EXCEPTION 'stale_blocks rows without first_seen exist (imported with --unbuilt); delete them first';
    END IF;
END $$;
COMMENT ON COLUMN stale_blocks.first_seen IS NULL;
ALTER TABLE stale_blocks ALTER COLUMN first_seen SET NOT NULL;
