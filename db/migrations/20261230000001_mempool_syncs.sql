-- migrate:up
-- Mempool recorder syncs (stratum-work#331): one row per completed mempool sync (startup, ZMQ sequence gap,
-- failed block fetch, or tracked-vs-node size mismatch), so readers can read gaps directly instead of inferring
-- them from mempool_txs rows closed with removed_src = 'resync' (which misses syncs that closed no rows).
CREATE TABLE mempool_syncs (
    finished_at   timestamptz PRIMARY KEY,  -- when the sync completed (matches removed_at of resync closures)
    last_event_at timestamptz CHECK (last_event_at IS NULL OR last_event_at <= finished_at),
                                            -- when the recorder last saw an event before the gap (NULL if none)
    reason        text        NOT NULL CHECK (reason IN ('startup', 'zmq_gap', 'block_fetch', 'size_mismatch'))
);

-- Least privilege: the recorder only appends sync facts; backend and web read them.
-- stratum_export and stratum_collector have no access to mempool tables.
GRANT INSERT ON mempool_syncs TO stratum_mempool;
GRANT SELECT ON mempool_syncs TO stratum_backend, stratum_web;

-- migrate:down
REVOKE ALL ON mempool_syncs FROM stratum_mempool, stratum_backend, stratum_web;
DROP TABLE mempool_syncs;
