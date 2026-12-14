-- migrate:up
-- VPN sources (sources.kind = 'vpn'): collector sessions to a pool that leave through a VPN exit in another region, so
-- the pool hands them work from its other servers. Their template CONTENTS count like any other source's (block
-- matching, template contents, every-connection views, counts), but their receive times include the tunnel (some
-- 100-250 ms, with jitter), so they NEVER enter a timing comparison: first seen, which connection or pool had it first,
-- lead before a block, fork lanes, races, latency, durations. Where only kind 'vpn' sources have something, it has no
-- time (NULL). One definition of "timeable" for every read: timing_source(kind), inlined (LANGUAGE sql IMMUTABLE).
--
-- Changed reads (with no kind 'vpn' source every result is identical to before):
-- - Source ranking everywhere: timeable sources first, then (site, replica) as before. A kind 'vpn' source ranks after
--   every timeable source of its pool, so the existing connection letters and ranks don't change.
-- - templates_copies(): a kind 'vpn' row has class 'vpn'. It is never primary (if a height has only kind 'vpn' rows
--   from a pool, it has no primary), never a member of a primary's copy group (first_seen, copies, copy_* arrays,
--   first_seen_latency_*), never counts as activity (active_rank: it turns no row into secondary_stream) and is never a
--   gap fill. Its primary_match and primary_received_at still say how its contents compare with the primary's.
--   templates_dedup() keeps class IN ('primary', 'gap_fill'), so kind 'vpn' rows are in no de-duplicated read. Both
--   stay LANGUAGE sql, STABLE, one statement, not STRICT: inlined, so the bounds reach chunk exclusion. Same signature
--   and result type: CREATE OR REPLACE, grants kept.
-- - stale_tip_templates(): templates counted from every source; first / last template and mined_after_switch over
--   timeable sources only (NULL when only kind 'vpn' sources had the pool's templates on that parent).
-- - unknown_parent_pools_refresh() / stale_parent_pools_refresh(): counts from every source; an exact-copy group is
--   represented by its earliest timeable copy when it has one; first_received / last_received over the pool's
--   timeable templates (NULL when none); extent_from / extent_to (new) over all of them, as read bounds.
-- Down refuses while any first_received / last_received is NULL (a kind 'vpn'-only row): recompute or delete those
-- rows first; it never invents a time.
CREATE FUNCTION timing_source(kind text) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT kind IS DISTINCT FROM 'vpn' $$;
COMMENT ON FUNCTION timing_source(text) IS
    'Whether a source of this sources.kind may enter timing comparisons: every kind except vpn (receive times include a tunnel).';

-- The parent summaries: first_received / last_received become timing (timeable copies only, NULL when a pool built on
-- the parent only through kind 'vpn' sources); extent_from / extent_to are the receive-time extent of every one of the
-- pool's templates there, kind 'vpn' included: the backend's read bounds for the next recompute and the range filter,
-- never a time to compare. Rows written before this migration had no kind 'vpn' source, so their extent is their times.
ALTER TABLE unknown_parent_pools ALTER COLUMN first_received DROP NOT NULL, ALTER COLUMN last_received DROP NOT NULL,
    ADD COLUMN extent_from timestamptz, ADD COLUMN extent_to timestamptz;
UPDATE unknown_parent_pools SET extent_from = first_received, extent_to = last_received;
ALTER TABLE unknown_parent_pools ALTER COLUMN extent_from SET NOT NULL, ALTER COLUMN extent_to SET NOT NULL;
ALTER TABLE stale_parent_pools ALTER COLUMN first_received DROP NOT NULL, ALTER COLUMN last_received DROP NOT NULL,
    ADD COLUMN extent_from timestamptz, ADD COLUMN extent_to timestamptz;
UPDATE stale_parent_pools SET extent_from = first_received, extent_to = last_received;
ALTER TABLE stale_parent_pools ALTER COLUMN extent_from SET NOT NULL, ALTER COLUMN extent_to SET NOT NULL;
-- template_set_feeds (backend/template_sets.py): a node seen only through kind 'vpn' sources has no first / last.
ALTER TABLE template_set_feeds ALTER COLUMN first_received DROP NOT NULL, ALTER COLUMN last_received DROP NOT NULL;
COMMENT ON COLUMN unknown_parent_pools.first_received IS
    'The first de-duplicated template received over the pool''s timeable sources (timing_source()); NULL when it built on the parent only through kind vpn sources.';
COMMENT ON COLUMN unknown_parent_pools.last_received IS 'The last, by the same rule as first_received.';
COMMENT ON COLUMN unknown_parent_pools.extent_from IS
    'The first receive time of any of the pool''s templates on the parent, kind vpn included: a read bound, never a time to compare.';
COMMENT ON COLUMN unknown_parent_pools.extent_to IS 'The last, by the same rule as extent_from.';
COMMENT ON COLUMN stale_parent_pools.first_received IS
    'The first de-duplicated template received over the pool''s timeable sources (timing_source()); NULL when it built on the block only through kind vpn sources.';
COMMENT ON COLUMN stale_parent_pools.last_received IS 'The last, by the same rule as first_received.';
COMMENT ON COLUMN stale_parent_pools.extent_from IS
    'The first receive time of any of the pool''s templates on the block, kind vpn included: a read bound, never a time to compare.';
COMMENT ON COLUMN stale_parent_pools.extent_to IS 'The last, by the same rule as extent_from.';
COMMENT ON COLUMN template_set_feeds.first_received IS
    'The node''s first counted template over timeable sources (timing_source()); NULL when only kind vpn sources had its templates.';
COMMENT ON COLUMN template_set_feeds.last_received IS 'The last, by the same rule as first_received.';

CREATE OR REPLACE FUNCTION templates_copies(h_from integer, h_to integer, t_from timestamptz, t_to timestamptz)
RETURNS TABLE (
    height integer, pool text, site text, replica text, source_id smallint, received_at timestamptz,
    received_at_offset_s integer, job_id text, prev_hash bytea, coinbase1 bytea, coinbase2 bytea,
    merkle_branches bytea, version bigint, nbits bigint, ntime bigint, clean_jobs boolean, extranonce1 bytea,
    extranonce2_length smallint, latency_ms real, latency_method latency_method, is_primary boolean, copy_no bigint,
    class text, first_seen timestamptz, copies bigint, copy_replicas text[], copy_sites text[],
    copy_times timestamptz[], primary_received_at timestamptz, primary_match text, source_rank integer,
    active_rank integer, first_seen_latency_ms real, first_seen_latency_method latency_method
)
LANGUAGE sql STABLE AS $$
SELECT c.height, c.pool, c.site, c.replica, c.source_id, c.received_at, c.received_at_offset_s, c.job_id,
       c.prev_hash, c.coinbase1, c.coinbase2, c.merkle_branches, c.version, c.nbits, c.ntime, c.clean_jobs,
       c.extranonce1, c.extranonce2_length, c.latency_ms, c.latency_method,
       c.is_primary, c.copy_no,
       CASE WHEN c.vpn THEN 'vpn' WHEN c.is_primary THEN 'primary' WHEN c.primary_copy THEN 'copy'
            WHEN c.active_rank < c.source_rank THEN 'secondary_stream' ELSE 'gap_fill' END AS class,
       CASE WHEN c.is_primary THEN c.copy_first_seen ELSE c.received_at END AS first_seen,
       CASE WHEN c.is_primary THEN c.copy_count ELSE 1 END AS copies,
       CASE WHEN c.is_primary THEN c.copy_replicas ELSE ARRAY[c.replica] END AS copy_replicas,
       CASE WHEN c.is_primary THEN c.copy_sites ELSE ARRAY[c.site] END AS copy_sites,
       CASE WHEN c.is_primary THEN c.copy_times ELSE ARRAY[c.received_at] END AS copy_times,
       c.primary_received_at,  -- the matched primary row's own received_at ('primary' and 'copy' rows)
       CASE WHEN c.is_primary THEN NULL WHEN c.primary_copy THEN 'copy' WHEN c.primary_has_key THEN 'extra'
            WHEN c.primary_has_job THEN 'near_miss' ELSE 'other_job' END AS primary_match,
       c.source_rank,          -- 1 = the pool's first source by (timeable before kind 'vpn', site, replica)
       c.active_rank,          -- the lowest-ranked source with a row in the activity window around this row
       -- the latency estimate of the connection whose copy set first_seen (the same CASE as first_seen)
       CASE WHEN c.is_primary THEN c.copy_first_latency_ms ELSE c.latency_ms END AS first_seen_latency_ms,
       CASE WHEN c.is_primary THEN c.copy_first_latency_method ELSE c.latency_method END AS first_seen_latency_method
  FROM (
    SELECT o.*,
           bool_or(o.is_primary)  OVER match_w AS primary_copy,    -- this copy number of this key has a primary row
           min(o.received_at)     OVER copy_w AS copy_first_seen,
           count(*)               OVER copy_w AS copy_count,
           array_agg(o.replica)   OVER copy_w AS copy_replicas,
           array_agg(o.site)      OVER copy_w AS copy_sites,
           array_agg(o.received_at) OVER copy_w AS copy_times,
           max(o.received_at) FILTER (WHERE o.is_primary) OVER match_w AS primary_received_at,
           bool_or(o.is_primary)  OVER key_w  AS primary_has_key,  -- the primary has this exact template
           bool_or(o.is_primary)  OVER job_w  AS primary_has_job,  -- ... or the same job with another ntime
           min(o.source_rank) FILTER (WHERE NOT o.vpn) OVER active_w AS active_rank,
           first_value(o.latency_ms)     OVER copy_first_w AS copy_first_latency_ms,     -- the earliest copy's own
           first_value(o.latency_method) OVER copy_first_w AS copy_first_latency_method  -- estimate and method
      FROM (
        SELECT t.*, s.name AS pool, s.site, s.replica, s.source_rank, s.vpn,
               NOT s.vpn AND s.source_rank = min(s.source_rank) OVER (PARTITION BY t.height, s.name) AS is_primary,
               row_number() OVER (PARTITION BY t.height, s.name, t.source_id, t.prev_hash, t.merkle_branches,
                                               t.version, t.nbits, t.ntime
                                  ORDER BY t.received_at, t.job_id, t.coinbase1, t.coinbase2) AS copy_no
          FROM templates t
          JOIN (SELECT id, name, site, replica, NOT timing_source(kind) AS vpn,
                       dense_rank() OVER (PARTITION BY name ORDER BY NOT timing_source(kind), site COLLATE "C",
                                          replica COLLATE "C")::integer AS source_rank
                  FROM sources) s ON s.id = t.source_id
         WHERE t.height BETWEEN h_from AND h_to AND t.received_at >= t_from AND t.received_at <= t_to
      ) o
    WINDOW match_w AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits, o.ntime, o.copy_no),
           -- a primary's copy group: the timeable copies only (a kind 'vpn' row is in a group of its own kind)
           copy_w AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits, o.ntime, o.copy_no,
                                   o.vpn),
           key_w  AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits, o.ntime),
           job_w  AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits),
           active_w AS (PARTITION BY o.height, o.pool ORDER BY o.received_at
                        RANGE BETWEEN template_stream_silence() PRECEDING AND template_stream_lead() FOLLOWING),
           -- the copies in receive order (min(received_at) OVER copy_w is the first); on an equal receive time the
           -- lower-ranked source, the primary, comes first
           copy_first_w AS (copy_w ORDER BY o.received_at, o.source_rank)
  ) c
$$;

CREATE OR REPLACE FUNCTION stale_tip_templates(from_height integer, to_height integer)
RETURNS TABLE (
    height integer, pool text, prev_hash bytea, prev_block_hash bytea, tip text,
    stale_block_hash bytea, stale_height integer, stale_full_block boolean, stale_mining_pool jsonb,
    stale_was_active boolean, reorg_id bigint, best_block_hash bytea,
    templates bigint, first_template_at timestamptz, last_template_at timestamptz,
    node_switch_at timestamptz, mined_after_switch interval
)
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $fn$
DECLARE t_from timestamptz; t_to timestamptz;
BEGIN
  SELECT hw.t_from, hw.t_to INTO t_from, t_to FROM height_window(from_height, to_height) hw;
  RETURN QUERY EXECUTE format($q$
  WITH per_source AS (   -- each exact template, per connection: how often it sent it, and when
    SELECT t.height, s.name AS pool, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime,
           count(*) AS n,
           -- times over timeable sources only (timing_source()): a kind 'vpn' connection's rows count, untimed
           min(t.received_at) FILTER (WHERE timing_source(s.kind)) AS first_at,
           max(t.received_at) FILTER (WHERE timing_source(s.kind)) AS last_at
      FROM templates t
      JOIN sources s ON s.id = t.source_id
      JOIN template_height_windows(%1$s, %2$s) w ON w.height = t.height
                                                AND t.received_at >= w.w_from AND t.received_at <= w.w_to
     WHERE t.height BETWEEN %1$s AND %2$s AND t.received_at >= %3$L AND t.received_at <= %4$L
     GROUP BY t.height, s.name, t.source_id, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime
  ), per_key AS (       -- each exact template, per pool: copies on other connections matched one-to-one
    SELECT p.height, p.pool, p.prev_hash, max(p.n) AS n, min(p.first_at) AS first_at, max(p.last_at) AS last_at
      FROM per_source p
     GROUP BY p.height, p.pool, p.prev_hash, p.merkle_branches, p.version, p.nbits, p.ntime
  ), g AS (
    SELECT k.height, k.pool, k.prev_hash, stratum_prev_hash_to_block_hash(k.prev_hash) AS prev_block_hash,
           sum(k.n)::bigint AS n, min(k.first_at) AS first_at, max(k.last_at) AS last_at
      FROM per_key k
     GROUP BY k.height, k.pool, k.prev_hash
  ), best AS (
    SELECT b.height, b.block_hash, b.seen_at
      FROM blocks b
     WHERE b.height BETWEEN %1$s - 1 AND %2$s - 1
       AND NOT EXISTS (SELECT 1 FROM stale_blocks x WHERE x.block_hash = b.block_hash AND x.reorged_in_at IS NULL)
  ), c AS (
    SELECT g.*,
           EXISTS (SELECT 1 FROM best WHERE best.height = g.height - 1 AND best.block_hash = g.prev_block_hash) AS on_best,
           (SELECT best.block_hash FROM best WHERE best.height = g.height - 1
             ORDER BY best.seen_at NULLS LAST, best.block_hash LIMIT 1) AS best_hash,
           (SELECT best.seen_at FROM best WHERE best.height = g.height - 1
             ORDER BY best.seen_at NULLS LAST, best.block_hash LIMIT 1) AS best_seen_at
      FROM g
  )
  SELECT c.height, c.pool, c.prev_hash, c.prev_block_hash,
         CASE WHEN s.block_hash IS NOT NULL THEN 'stale' ELSE 'unknown' END,
         s.block_hash, s.height, s.full_block, s.mining_pool, s.was_active, s.reorg_id, c.best_hash,
         c.n, c.first_at, c.last_at,
         COALESCE(r.detected_at, c.best_seen_at),
         c.last_at - COALESCE(r.detected_at, c.best_seen_at)
    FROM c
    LEFT JOIN stale_blocks s ON s.block_hash = c.prev_block_hash AND s.reorged_in_at IS NULL
    LEFT JOIN chain_reorgs r ON r.id = s.reorg_id
   WHERE NOT c.on_best
     AND (s.block_hash IS NOT NULL OR c.best_hash IS NOT NULL)
   ORDER BY c.height DESC, c.first_at, c.pool
  $q$, from_height, to_height, t_from, t_to);
END $fn$;

CREATE OR REPLACE FUNCTION unknown_parent_pools_refresh(p_prev_hash bytea, p_heights integer[], p_from timestamptz,
                                             p_to timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $fn$
DECLARE
    written integer;
BEGIN
    EXECUTE $q$
    WITH src AS (
      SELECT id, name, timing_source(kind) AS timing,
             dense_rank() OVER (PARTITION BY name ORDER BY NOT timing_source(kind), site COLLATE "C",
                                replica COLLATE "C")::int AS conn
        FROM sources
    ), c AS (
      SELECT t.*, s.name AS pool, s.conn, s.timing FROM templates t JOIN src s ON s.id = t.source_id
       WHERE t.prev_hash = $1 AND t.height = ANY ($2) AND t.received_at >= $3 AND t.received_at <= $4
    ), k AS (
      SELECT c.*, row_number() OVER (PARTITION BY c.height, c.pool, c.source_id, c.prev_hash, c.merkle_branches,
                                                  c.version, c.nbits, c.ntime
                                     ORDER BY c.received_at, c.job_id, c.coinbase1, c.coinbase2) AS copy_no
        FROM c
    ), d AS (
      SELECT DISTINCT ON (k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no) k.*
        FROM k
       ORDER BY k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no,
                NOT k.timing, k.received_at, k.source_id, k.job_id
    ), g AS (
      SELECT pool, count(*)::int AS n,
             min(received_at) FILTER (WHERE timing) AS first_received,   -- timeable copies only: NULL when none
             max(received_at) FILTER (WHERE timing) AS last_received,
             count(*) FILTER (WHERE position('\xfabe6d6d'::bytea IN coinbase1) > 0
                                 OR position('\xfabe6d6d'::bytea IN coinbase2) > 0)::int AS auxpow
        FROM d GROUP BY pool
    ), hc AS (
      SELECT pool, jsonb_object_agg(height, n) AS heights
        FROM (SELECT pool, height, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), nc AS (
      SELECT pool, jsonb_object_agg(nbits, n) AS nbits
        FROM (SELECT pool, nbits, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), cc AS (
      SELECT pool, array_agg(DISTINCT conn ORDER BY conn) AS conns,
             min(received_at) AS extent_from, max(received_at) AS extent_to   -- every row: read bounds, not times
        FROM k GROUP BY pool
    ), r AS (
      SELECT g.pool, g.n, g.first_received, g.last_received, cc.extent_from, cc.extent_to, g.auxpow, cc.conns, hc.heights,
             nc.nbits
        FROM g JOIN hc USING (pool) JOIN nc USING (pool) JOIN cc USING (pool)
    ), up AS (
      INSERT INTO unknown_parent_pools AS u (prev_hash, pool, n, first_received, last_received, extent_from, extent_to,
                                             auxpow, conns, heights, nbits, computed_at)
      SELECT $1, r.pool, r.n, r.first_received, r.last_received, r.extent_from, r.extent_to, r.auxpow, r.conns, r.heights,
             r.nbits, now() FROM r
      ON CONFLICT (prev_hash, pool) DO UPDATE SET
        n = EXCLUDED.n, first_received = EXCLUDED.first_received, last_received = EXCLUDED.last_received,
        extent_from = EXCLUDED.extent_from, extent_to = EXCLUDED.extent_to,
        auxpow = EXCLUDED.auxpow, conns = EXCLUDED.conns, heights = EXCLUDED.heights, nbits = EXCLUDED.nbits,
        computed_at = EXCLUDED.computed_at
      RETURNING 1
    ), gone AS (
      DELETE FROM unknown_parent_pools u WHERE u.prev_hash = $1 AND NOT EXISTS (SELECT 1 FROM r WHERE r.pool = u.pool)
    )
    SELECT count(*)::int FROM up
    $q$ INTO written USING p_prev_hash, p_heights, p_from, p_to;
    RETURN written;
END
$fn$;

CREATE OR REPLACE FUNCTION stale_parent_pools_refresh(p_block bytea, p_height integer, p_from timestamptz, p_to timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $fn$
DECLARE
    written integer;
BEGIN
    EXECUTE $q$
    WITH src AS (
      SELECT id, name, timing_source(kind) AS timing,
             dense_rank() OVER (PARTITION BY name ORDER BY NOT timing_source(kind), site COLLATE "C",
                                replica COLLATE "C")::int AS conn
        FROM sources
    ), c AS (
      SELECT t.height, t.source_id, t.prev_hash, t.received_at, t.merkle_branches, t.version, t.nbits, t.ntime,
             t.job_id, s.name AS pool, s.conn, s.timing
        FROM templates t JOIN src s ON s.id = t.source_id
       WHERE t.height = $2 AND t.received_at >= $3 AND t.received_at <= $4 AND t.prev_hash = $1
    ), k AS (
      SELECT c.*, row_number() OVER (PARTITION BY c.height, c.pool, c.source_id, c.prev_hash, c.merkle_branches,
                                                  c.version, c.nbits, c.ntime
                                     ORDER BY c.received_at, c.job_id) AS copy_no
        FROM c
    ), d AS (
      SELECT DISTINCT ON (k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no) k.*
        FROM k
       ORDER BY k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no,
                NOT k.timing, k.received_at, k.source_id, k.job_id
    ), g AS (
      SELECT pool, count(*)::int AS n,
             min(received_at) FILTER (WHERE timing) AS first_received,   -- timeable copies only: NULL when none
             max(received_at) FILTER (WHERE timing) AS last_received
        FROM d GROUP BY pool
    ), hc AS (
      SELECT pool, jsonb_object_agg(height, n) AS heights
        FROM (SELECT pool, height, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), nc AS (
      SELECT pool, jsonb_object_agg(nbits, n) AS nbits
        FROM (SELECT pool, nbits, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), cc AS (
      SELECT pool, array_agg(DISTINCT conn ORDER BY conn) AS conns,
             min(received_at) AS extent_from, max(received_at) AS extent_to   -- every row: read bounds, not times
        FROM k GROUP BY pool
    ), r AS (
      SELECT g.pool, g.n, g.first_received, g.last_received, cc.extent_from, cc.extent_to, cc.conns, hc.heights, nc.nbits
        FROM g JOIN hc USING (pool) JOIN nc USING (pool) JOIN cc USING (pool)
    ), up AS (
      INSERT INTO stale_parent_pools AS u (prev_hash, pool, n, first_received, last_received, extent_from, extent_to,
                                           conns, heights, nbits, computed_at)
      SELECT $1, r.pool, r.n, r.first_received, r.last_received, r.extent_from, r.extent_to, r.conns, r.heights, r.nbits,
             now() FROM r
      ON CONFLICT (prev_hash, pool) DO UPDATE SET
        n = EXCLUDED.n, first_received = EXCLUDED.first_received, last_received = EXCLUDED.last_received,
        extent_from = EXCLUDED.extent_from, extent_to = EXCLUDED.extent_to,
        conns = EXCLUDED.conns, heights = EXCLUDED.heights, nbits = EXCLUDED.nbits, computed_at = EXCLUDED.computed_at
      RETURNING 1
    ), gone AS (
      DELETE FROM stale_parent_pools u WHERE u.prev_hash = $1 AND NOT EXISTS (SELECT 1 FROM r WHERE r.pool = u.pool)
    )
    SELECT count(*)::int FROM up
    $q$ INTO written USING stratum_prev_hash_to_block_hash(p_block), p_height, p_from, p_to;
    RETURN written;
END
$fn$;

-- migrate:down
-- The previous bodies (templates_copies: 20261123000001; stale_tip_templates: 20261118000006;
-- unknown_parent_pools_refresh: 20261119000003; stale_parent_pools_refresh: 20261120000001), the columns as they were,
-- then timing_source(). Refuses while a row has no time (only kind 'vpn' sources had its templates).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM unknown_parent_pools WHERE first_received IS NULL OR last_received IS NULL)
       OR EXISTS (SELECT 1 FROM stale_parent_pools WHERE first_received IS NULL OR last_received IS NULL)
       OR EXISTS (SELECT 1 FROM template_set_feeds WHERE first_received IS NULL OR last_received IS NULL) THEN
        RAISE EXCEPTION 'rows without a time (kind vpn sources only) exist in unknown_parent_pools, stale_parent_pools or template_set_feeds; recompute or delete them first';
    END IF;
END $$;
COMMENT ON COLUMN unknown_parent_pools.first_received IS NULL;
COMMENT ON COLUMN unknown_parent_pools.last_received IS NULL;
COMMENT ON COLUMN stale_parent_pools.first_received IS NULL;
COMMENT ON COLUMN stale_parent_pools.last_received IS NULL;
COMMENT ON COLUMN template_set_feeds.first_received IS NULL;
COMMENT ON COLUMN template_set_feeds.last_received IS NULL;

CREATE OR REPLACE FUNCTION templates_copies(h_from integer, h_to integer, t_from timestamptz, t_to timestamptz)
RETURNS TABLE (
    height integer, pool text, site text, replica text, source_id smallint, received_at timestamptz,
    received_at_offset_s integer, job_id text, prev_hash bytea, coinbase1 bytea, coinbase2 bytea,
    merkle_branches bytea, version bigint, nbits bigint, ntime bigint, clean_jobs boolean, extranonce1 bytea,
    extranonce2_length smallint, latency_ms real, latency_method latency_method, is_primary boolean, copy_no bigint,
    class text, first_seen timestamptz, copies bigint, copy_replicas text[], copy_sites text[],
    copy_times timestamptz[], primary_received_at timestamptz, primary_match text, source_rank integer,
    active_rank integer, first_seen_latency_ms real, first_seen_latency_method latency_method
)
LANGUAGE sql STABLE AS $$
SELECT c.height, c.pool, c.site, c.replica, c.source_id, c.received_at, c.received_at_offset_s, c.job_id,
       c.prev_hash, c.coinbase1, c.coinbase2, c.merkle_branches, c.version, c.nbits, c.ntime, c.clean_jobs,
       c.extranonce1, c.extranonce2_length, c.latency_ms, c.latency_method,
       c.is_primary, c.copy_no,
       CASE WHEN c.is_primary THEN 'primary' WHEN c.primary_copy THEN 'copy'
            WHEN c.active_rank < c.source_rank THEN 'secondary_stream' ELSE 'gap_fill' END AS class,
       CASE WHEN c.is_primary THEN c.copy_first_seen ELSE c.received_at END AS first_seen,
       CASE WHEN c.is_primary THEN c.copy_count ELSE 1 END AS copies,
       CASE WHEN c.is_primary THEN c.copy_replicas ELSE ARRAY[c.replica] END AS copy_replicas,
       CASE WHEN c.is_primary THEN c.copy_sites ELSE ARRAY[c.site] END AS copy_sites,
       CASE WHEN c.is_primary THEN c.copy_times ELSE ARRAY[c.received_at] END AS copy_times,
       c.primary_received_at,  -- the matched primary row's own received_at ('primary' and 'copy' rows)
       CASE WHEN c.is_primary THEN NULL WHEN c.primary_copy THEN 'copy' WHEN c.primary_has_key THEN 'extra'
            WHEN c.primary_has_job THEN 'near_miss' ELSE 'other_job' END AS primary_match,
       c.source_rank,          -- 1 = the pool's first source by (site, replica)
       c.active_rank,          -- the lowest-ranked source with a row in the activity window around this row
       -- the latency estimate of the connection whose copy set first_seen (the same CASE as first_seen)
       CASE WHEN c.is_primary THEN c.copy_first_latency_ms ELSE c.latency_ms END AS first_seen_latency_ms,
       CASE WHEN c.is_primary THEN c.copy_first_latency_method ELSE c.latency_method END AS first_seen_latency_method
  FROM (
    SELECT o.*,
           bool_or(o.is_primary)  OVER copy_w AS primary_copy,     -- this copy number of this key has a primary row
           min(o.received_at)     OVER copy_w AS copy_first_seen,
           count(*)               OVER copy_w AS copy_count,
           array_agg(o.replica)   OVER copy_w AS copy_replicas,
           array_agg(o.site)      OVER copy_w AS copy_sites,
           array_agg(o.received_at) OVER copy_w AS copy_times,
           max(o.received_at) FILTER (WHERE o.is_primary) OVER copy_w AS primary_received_at,
           bool_or(o.is_primary)  OVER key_w  AS primary_has_key,  -- the primary has this exact template
           bool_or(o.is_primary)  OVER job_w  AS primary_has_job,  -- ... or the same job with another ntime
           min(o.source_rank)     OVER active_w AS active_rank,
           first_value(o.latency_ms)     OVER copy_first_w AS copy_first_latency_ms,     -- the earliest copy's own
           first_value(o.latency_method) OVER copy_first_w AS copy_first_latency_method  -- estimate and method
      FROM (
        SELECT t.*, s.name AS pool, s.site, s.replica, s.source_rank,
               s.source_rank = min(s.source_rank) OVER (PARTITION BY t.height, s.name) AS is_primary,
               row_number() OVER (PARTITION BY t.height, s.name, t.source_id, t.prev_hash, t.merkle_branches,
                                               t.version, t.nbits, t.ntime
                                  ORDER BY t.received_at, t.job_id, t.coinbase1, t.coinbase2) AS copy_no
          FROM templates t
          JOIN (SELECT id, name, site, replica,
                       dense_rank() OVER (PARTITION BY name ORDER BY site COLLATE "C", replica COLLATE "C")::integer
                         AS source_rank
                  FROM sources) s ON s.id = t.source_id
         WHERE t.height BETWEEN h_from AND h_to AND t.received_at >= t_from AND t.received_at <= t_to
      ) o
    WINDOW copy_w AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits, o.ntime, o.copy_no),
           key_w  AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits, o.ntime),
           job_w  AS (PARTITION BY o.height, o.pool, o.prev_hash, o.merkle_branches, o.version, o.nbits),
           active_w AS (PARTITION BY o.height, o.pool ORDER BY o.received_at
                        RANGE BETWEEN template_stream_silence() PRECEDING AND template_stream_lead() FOLLOWING),
           -- the copies in receive order (min(received_at) OVER copy_w is the first); on an equal receive time the
           -- lower-ranked source, the primary, comes first
           copy_first_w AS (copy_w ORDER BY o.received_at, o.source_rank)
  ) c
$$;

CREATE OR REPLACE FUNCTION stale_tip_templates(from_height integer, to_height integer)
RETURNS TABLE (
    height integer, pool text, prev_hash bytea, prev_block_hash bytea, tip text,
    stale_block_hash bytea, stale_height integer, stale_full_block boolean, stale_mining_pool jsonb,
    stale_was_active boolean, reorg_id bigint, best_block_hash bytea,
    templates bigint, first_template_at timestamptz, last_template_at timestamptz,
    node_switch_at timestamptz, mined_after_switch interval
)
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $fn$
DECLARE t_from timestamptz; t_to timestamptz;
BEGIN
  SELECT hw.t_from, hw.t_to INTO t_from, t_to FROM height_window(from_height, to_height) hw;
  RETURN QUERY EXECUTE format($q$
  WITH per_source AS (   -- each exact template, per connection: how often it sent it, and when
    SELECT t.height, s.name AS pool, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime,
           count(*) AS n, min(t.received_at) AS first_at, max(t.received_at) AS last_at
      FROM templates t
      JOIN sources s ON s.id = t.source_id
      JOIN template_height_windows(%1$s, %2$s) w ON w.height = t.height
                                                AND t.received_at >= w.w_from AND t.received_at <= w.w_to
     WHERE t.height BETWEEN %1$s AND %2$s AND t.received_at >= %3$L AND t.received_at <= %4$L
     GROUP BY t.height, s.name, t.source_id, t.prev_hash, t.merkle_branches, t.version, t.nbits, t.ntime
  ), per_key AS (       -- each exact template, per pool: copies on other connections matched one-to-one
    SELECT p.height, p.pool, p.prev_hash, max(p.n) AS n, min(p.first_at) AS first_at, max(p.last_at) AS last_at
      FROM per_source p
     GROUP BY p.height, p.pool, p.prev_hash, p.merkle_branches, p.version, p.nbits, p.ntime
  ), g AS (
    SELECT k.height, k.pool, k.prev_hash, stratum_prev_hash_to_block_hash(k.prev_hash) AS prev_block_hash,
           sum(k.n)::bigint AS n, min(k.first_at) AS first_at, max(k.last_at) AS last_at
      FROM per_key k
     GROUP BY k.height, k.pool, k.prev_hash
  ), best AS (
    SELECT b.height, b.block_hash, b.seen_at
      FROM blocks b
     WHERE b.height BETWEEN %1$s - 1 AND %2$s - 1
       AND NOT EXISTS (SELECT 1 FROM stale_blocks x WHERE x.block_hash = b.block_hash AND x.reorged_in_at IS NULL)
  ), c AS (
    SELECT g.*,
           EXISTS (SELECT 1 FROM best WHERE best.height = g.height - 1 AND best.block_hash = g.prev_block_hash) AS on_best,
           (SELECT best.block_hash FROM best WHERE best.height = g.height - 1
             ORDER BY best.seen_at NULLS LAST, best.block_hash LIMIT 1) AS best_hash,
           (SELECT best.seen_at FROM best WHERE best.height = g.height - 1
             ORDER BY best.seen_at NULLS LAST, best.block_hash LIMIT 1) AS best_seen_at
      FROM g
  )
  SELECT c.height, c.pool, c.prev_hash, c.prev_block_hash,
         CASE WHEN s.block_hash IS NOT NULL THEN 'stale' ELSE 'unknown' END,
         s.block_hash, s.height, s.full_block, s.mining_pool, s.was_active, s.reorg_id, c.best_hash,
         c.n, c.first_at, c.last_at,
         COALESCE(r.detected_at, c.best_seen_at),
         c.last_at - COALESCE(r.detected_at, c.best_seen_at)
    FROM c
    LEFT JOIN stale_blocks s ON s.block_hash = c.prev_block_hash AND s.reorged_in_at IS NULL
    LEFT JOIN chain_reorgs r ON r.id = s.reorg_id
   WHERE NOT c.on_best
     AND (s.block_hash IS NOT NULL OR c.best_hash IS NOT NULL)
   ORDER BY c.height DESC, c.first_at, c.pool
  $q$, from_height, to_height, t_from, t_to);
END $fn$;

CREATE OR REPLACE FUNCTION unknown_parent_pools_refresh(p_prev_hash bytea, p_heights integer[], p_from timestamptz,
                                             p_to timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $fn$
DECLARE
    written integer;
BEGIN
    EXECUTE $q$
    WITH src AS (
      SELECT id, name, dense_rank() OVER (PARTITION BY name ORDER BY site COLLATE "C", replica COLLATE "C")::int AS conn
        FROM sources
    ), c AS (
      SELECT t.*, s.name AS pool, s.conn FROM templates t JOIN src s ON s.id = t.source_id
       WHERE t.prev_hash = $1 AND t.height = ANY ($2) AND t.received_at >= $3 AND t.received_at <= $4
    ), k AS (
      SELECT c.*, row_number() OVER (PARTITION BY c.height, c.pool, c.source_id, c.prev_hash, c.merkle_branches,
                                                  c.version, c.nbits, c.ntime
                                     ORDER BY c.received_at, c.job_id, c.coinbase1, c.coinbase2) AS copy_no
        FROM c
    ), d AS (
      SELECT DISTINCT ON (k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no) k.*
        FROM k
       ORDER BY k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no,
                k.received_at, k.source_id, k.job_id
    ), g AS (
      SELECT pool, count(*)::int AS n, min(received_at) AS first_received, max(received_at) AS last_received,
             count(*) FILTER (WHERE position('\xfabe6d6d'::bytea IN coinbase1) > 0
                                 OR position('\xfabe6d6d'::bytea IN coinbase2) > 0)::int AS auxpow
        FROM d GROUP BY pool
    ), hc AS (
      SELECT pool, jsonb_object_agg(height, n) AS heights
        FROM (SELECT pool, height, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), nc AS (
      SELECT pool, jsonb_object_agg(nbits, n) AS nbits
        FROM (SELECT pool, nbits, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), cc AS (
      SELECT pool, array_agg(DISTINCT conn ORDER BY conn) AS conns FROM k GROUP BY pool
    ), r AS (
      SELECT g.pool, g.n, g.first_received, g.last_received, g.auxpow, cc.conns, hc.heights, nc.nbits
        FROM g JOIN hc USING (pool) JOIN nc USING (pool) JOIN cc USING (pool)
    ), up AS (
      INSERT INTO unknown_parent_pools AS u (prev_hash, pool, n, first_received, last_received, auxpow, conns, heights,
                                             nbits, computed_at)
      SELECT $1, r.pool, r.n, r.first_received, r.last_received, r.auxpow, r.conns, r.heights, r.nbits, now() FROM r
      ON CONFLICT (prev_hash, pool) DO UPDATE SET
        n = EXCLUDED.n, first_received = EXCLUDED.first_received, last_received = EXCLUDED.last_received,
        auxpow = EXCLUDED.auxpow, conns = EXCLUDED.conns, heights = EXCLUDED.heights, nbits = EXCLUDED.nbits,
        computed_at = EXCLUDED.computed_at
      RETURNING 1
    ), gone AS (
      DELETE FROM unknown_parent_pools u WHERE u.prev_hash = $1 AND NOT EXISTS (SELECT 1 FROM r WHERE r.pool = u.pool)
    )
    SELECT count(*)::int FROM up
    $q$ INTO written USING p_prev_hash, p_heights, p_from, p_to;
    RETURN written;
END
$fn$;

CREATE OR REPLACE FUNCTION stale_parent_pools_refresh(p_block bytea, p_height integer, p_from timestamptz, p_to timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $fn$
DECLARE
    written integer;
BEGIN
    EXECUTE $q$
    WITH src AS (
      SELECT id, name, dense_rank() OVER (PARTITION BY name ORDER BY site COLLATE "C", replica COLLATE "C")::int AS conn
        FROM sources
    ), c AS (
      SELECT t.height, t.source_id, t.prev_hash, t.received_at, t.merkle_branches, t.version, t.nbits, t.ntime,
             t.job_id, s.name AS pool, s.conn
        FROM templates t JOIN src s ON s.id = t.source_id
       WHERE t.height = $2 AND t.received_at >= $3 AND t.received_at <= $4 AND t.prev_hash = $1
    ), k AS (
      SELECT c.*, row_number() OVER (PARTITION BY c.height, c.pool, c.source_id, c.prev_hash, c.merkle_branches,
                                                  c.version, c.nbits, c.ntime
                                     ORDER BY c.received_at, c.job_id) AS copy_no
        FROM c
    ), d AS (
      SELECT DISTINCT ON (k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no) k.*
        FROM k
       ORDER BY k.height, k.pool, k.prev_hash, k.merkle_branches, k.version, k.nbits, k.ntime, k.copy_no,
                k.received_at, k.source_id, k.job_id
    ), g AS (
      SELECT pool, count(*)::int AS n, min(received_at) AS first_received, max(received_at) AS last_received
        FROM d GROUP BY pool
    ), hc AS (
      SELECT pool, jsonb_object_agg(height, n) AS heights
        FROM (SELECT pool, height, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), nc AS (
      SELECT pool, jsonb_object_agg(nbits, n) AS nbits
        FROM (SELECT pool, nbits, count(*) AS n FROM d GROUP BY 1, 2) x GROUP BY pool
    ), cc AS (
      SELECT pool, array_agg(DISTINCT conn ORDER BY conn) AS conns FROM k GROUP BY pool
    ), r AS (
      SELECT g.pool, g.n, g.first_received, g.last_received, cc.conns, hc.heights, nc.nbits
        FROM g JOIN hc USING (pool) JOIN nc USING (pool) JOIN cc USING (pool)
    ), up AS (
      INSERT INTO stale_parent_pools AS u (prev_hash, pool, n, first_received, last_received, conns, heights, nbits,
                                           computed_at)
      SELECT $1, r.pool, r.n, r.first_received, r.last_received, r.conns, r.heights, r.nbits, now() FROM r
      ON CONFLICT (prev_hash, pool) DO UPDATE SET
        n = EXCLUDED.n, first_received = EXCLUDED.first_received, last_received = EXCLUDED.last_received,
        conns = EXCLUDED.conns, heights = EXCLUDED.heights, nbits = EXCLUDED.nbits, computed_at = EXCLUDED.computed_at
      RETURNING 1
    ), gone AS (
      DELETE FROM stale_parent_pools u WHERE u.prev_hash = $1 AND NOT EXISTS (SELECT 1 FROM r WHERE r.pool = u.pool)
    )
    SELECT count(*)::int FROM up
    $q$ INTO written USING stratum_prev_hash_to_block_hash(p_block), p_height, p_from, p_to;
    RETURN written;
END
$fn$;

ALTER TABLE unknown_parent_pools DROP COLUMN extent_from, DROP COLUMN extent_to,
    ALTER COLUMN first_received SET NOT NULL, ALTER COLUMN last_received SET NOT NULL;
ALTER TABLE stale_parent_pools DROP COLUMN extent_from, DROP COLUMN extent_to,
    ALTER COLUMN first_received SET NOT NULL, ALTER COLUMN last_received SET NOT NULL;
ALTER TABLE template_set_feeds ALTER COLUMN first_received SET NOT NULL, ALTER COLUMN last_received SET NOT NULL;
DROP FUNCTION timing_source(text);
