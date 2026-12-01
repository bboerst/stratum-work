-- migrate:up
-- Template positions 1-15 (stratum-work#180 slice 4, #95), kept by the backend's resolver (backend/resolver.py):
-- which transactions sit at positions 1-15 of each template, read from its first four merkle branches against our
-- recorded mempool (mempool_txs, mempool_tx_inputs).
--
-- Every stored position is HASH-VERIFIED: position 1 is merkle branch 0 itself (a txid); positions 2-3, 4-7 and 8-15
-- are stored only when candidate transactions from our mempool reproduce branch 1, 2 or 3 exactly. Levels are read in
-- order and stop at the first that doesn't match. A level that doesn't match means only that our candidates didn't
-- reproduce it, never anything about the pool: the template may hold transactions we never saw, or order them
-- differently from the candidate order (backend/resolver.py says which order).
--
-- The unit is a transaction SET: templates of one height on one parent with the same first four merkle branches and
-- the same branch count carry the same positions 1-15, so each set is read once, against the mempool at the earliest
-- receive time of any template carrying it. (Templates differing only in branch count above 5 have the same positions
-- 1-15 too, but are read apart, each at its own first arrival, as the analyses this was validated against did.) Sets
-- of height h come from the non-empty templates of h received in h's window (template_height_windows) on a Bitcoin
-- block at h - 1 we know (bitcoin_parents), read once that window has closed. A template finds its set with
--
--   JOIN template_decodes d ON d.height = t.height AND d.prev_hash = t.prev_hash
--    AND d.branches = substring(t.merkle_branches FROM 1 FOR 128)
--    AND d.branch_count = length(t.merkle_branches) / 32
--
-- Rows are recomputed whole per height (delete + insert): idempotent.

-- The heights read, with when: what has been read (a height with no non-empty template has a row here only).
CREATE TABLE template_decode_heights (
    height     integer     PRIMARY KEY,
    templates  integer     NOT NULL,   -- non-empty templates read at this height (all feeds, all connections)
    sets       integer     NOT NULL,   -- distinct sets among them (rows in template_decodes)
    decoded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE template_decodes (
    height       integer     NOT NULL,
    prev_hash    bytea       NOT NULL,   -- templates.prev_hash (stratum word order) of the set's parent
    branches     bytea       NOT NULL,   -- the first min(n, 4) merkle branches: substring(merkle_branches FROM 1 FOR 128)
    branch_count smallint    NOT NULL CHECK (branch_count >= 1),   -- all the template's merkle branches
    received_at  timestamptz NOT NULL,   -- the earliest receive time of a template carrying the set: the mempool read
    templates    integer     NOT NULL CHECK (templates > 0),   -- templates carrying it (all feeds and connections)
    candidates   smallint    NOT NULL CHECK (candidates >= 0), -- mempool candidates listed at received_at (at most
                                                               -- 63; 0 = our mempool held nothing to try)
    verified_to  smallint    NOT NULL CHECK (verified_to IN (1, 3, 7, 15)),   -- positions 1..verified_to are known
    txids        bytea       NOT NULL CHECK (octet_length(txids) = 32 * verified_to),
                                         -- their txids, position 1 first, 32 bytes each, internal byte order (as
                                         -- mempool_txs.txid and merkle_branches)
    full_15      boolean     GENERATED ALWAYS AS (verified_to = 15) STORED,   -- positions 1-15 all verified
    PRIMARY KEY (height, prev_hash, branches, branch_count)
);

COMMENT ON TABLE template_decodes IS
    'Hash-verified positions 1-15 per transaction set (backend/resolver.py). A level not verified says nothing about the pool.';

GRANT SELECT, INSERT, DELETE ON template_decode_heights, template_decodes TO stratum_backend;
GRANT SELECT ON template_decode_heights, template_decodes TO stratum_web;

-- migrate:down
DROP TABLE template_decodes;
DROP TABLE template_decode_heights;
