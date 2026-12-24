-- migrate:up
-- Per-height exact block-template matches (docs/methodology.md, "Template providers"): per (height, feed, pool paid)
-- node, whether any of that node's counted non-empty templates at height h carried exactly the active chain block's
-- transaction set (identical non-empty merkle_branches, as block_template_matches() judges a full match).
--
-- Stored as a counted fact alongside template_set_feeds by backend/template_sets.py once height h's receive window
-- has closed (never a provider judgement: which provider group a matched node belongs to is derived at read time).
-- Existing rows filled before this migration default to false until re-counted (python -m template_sets --backfill);
-- empty blocks (length(merkle_branches) = 0) and blocks without stored branches are always false.
--
-- Partial index on matched_block = true keeps per-epoch reads of matched nodes fast (~1-4 rows per matched height).
-- Runs inside dbmate's migration transaction (acquires a brief SHARE lock on template_set_feeds, ~3.9M rows, building
-- an empty partial index because all existing rows default to false).
ALTER TABLE template_set_feeds ADD COLUMN matched_block boolean NOT NULL DEFAULT false;

CREATE INDEX template_set_feeds_matched_block
    ON template_set_feeds (height)
    WHERE matched_block;

COMMENT ON COLUMN template_set_feeds.matched_block IS
    'Whether any counted non-empty template of this (height, feed, pool_id) node carried exactly the active chain block''s non-empty merkle_branches (backend/template_sets.py).';

-- migrate:down
DROP INDEX IF EXISTS template_set_feeds_matched_block;
ALTER TABLE template_set_feeds DROP COLUMN matched_block;
