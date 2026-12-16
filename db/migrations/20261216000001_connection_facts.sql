-- migrate:up
-- The Connections visual (stratum-work#483): what each collector's direct pool connection looks like at the TCP level,
-- read from the collectors' ingest_events kind 'tcp' rows (20261215000002), without any address.
--
-- address_owners: who owns each address the connections reached, kept by the backend (address_owners.py) from public
-- data: the routing registry (RIPEstat: the announcing AS and its prefix) and the address ranges cloud and CDN
-- providers publish (provider, region, service). Addresses are collection details: this table is private to the
-- backend, like ingest_events.
CREATE TABLE address_owners (
    addr         inet        PRIMARY KEY,
    asn          integer,                 -- the AS announcing the address (NULL: not announced / lookup failed)
    as_name      text,
    prefix       cidr,                    -- the announced prefix
    provider     text,                    -- from a provider's published ranges: 'AWS', 'Google Cloud', 'Cloudflare', ...
    region       text,
    service      text,
    looked_up_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON address_owners TO stratum_backend;

CREATE INDEX ingest_events_tcp_ended ON ingest_events (ended_at) WHERE kind = 'tcp';

-- connection_addr: the address part of a Go host:port ("192.0.2.1:3333", "[2001:db8::1]:3333").
CREATE FUNCTION connection_addr(hostport text) RETURNS inet
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN hostport IS NULL THEN NULL
                ELSE btrim(regexp_replace(hostport, ':[0-9]+$', ''), '[]')::inet END
$$;

-- connection_end_class: why a connection ended, as a class; the raw text can hold both addresses.
CREATE FUNCTION connection_end_class(reason text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN reason IS NULL THEN NULL
        WHEN reason = 'shutdown' THEN 'shutdown'
        WHEN reason ~ 'EOF$' THEN 'eof'
        WHEN reason ~ 'connection reset' THEN 'reset'
        WHEN reason ~ 'no response to' THEN 'no_response'
        WHEN reason ~ 'i/o timeout' THEN 'timeout'
        ELSE 'other' END
$$;

-- connection_facts(from, to): one row per source with tcp snapshots taken in [from, to). Never returns an address,
-- a port, a host name, a DNS answer or a raw error: addresses become address_group (feeds with the same number reached
-- the same address in the window; numbered per call) and an owner, errors become classes. SECURITY DEFINER so the web
-- role reads this without reading ingest_events or address_owners.
--   connections        distinct connections (connect times) with a snapshot in the window
--   addresses          distinct addresses this source's connections reached
--   address_group      the most recent connection's address, numbered (1, 2, ...) in order of first use in the window
--   asn, as_name, provider, region, service: that address's owner (address_owners)
--   peer_wscale        the pool side's TCP window scale (tcpi_snd_wscale) at the latest connect; options = tcpi_options
--   snd_mss, pmtu      as the kernel sees them: capped by our own path too
--   rtt_ms_p50, rtt_ms_min, rttvar_ms_p50: smoothed RTT, the minimum RTT and RTT variance over all snapshots
--   segs_out, segs_in, retrans, rto, reord_seen, dsack_dups: summed over connections, each counted at its last snapshot
--   connect_ms_p50     TCP connect time
--   ends_*             connections that ended in the window, by class (end snapshots)
CREATE FUNCTION connection_facts(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (source_id smallint, pool text, site text, replica text, connections integer, addresses integer,
               address_group integer, asn integer, as_name text, provider text, region text, service text,
               peer_wscale integer, options integer, snd_mss integer, pmtu integer,
               rtt_ms_p50 real, rtt_ms_min real, rttvar_ms_p50 real,
               segs_out bigint, segs_in bigint, retrans bigint, rto bigint, reord_seen bigint, dsack_dups bigint,
               connect_ms_p50 real, ends_eof integer, ends_reset integer, ends_timeout integer,
               ends_no_response integer, ends_shutdown integer, ends_other integer, last_snapshot timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    WITH snaps AS (
        SELECT e.source_id, e.started_at AS conn, e.ended_at AS at, e.detail->>'phase' AS phase, e.detail->'tcp_info' AS ti,
               e.detail
        FROM ingest_events e
        WHERE e.kind = 'tcp' AND e.ended_at >= p_from AND e.ended_at < p_to
    ),
    conn_addr AS (  -- every connection's address, from its connect snapshot (taken before the window if need be)
        SELECT DISTINCT ON (e.source_id, e.started_at) e.source_id, e.started_at AS conn,
               connection_addr(e.detail->>'remote_addr') AS addr, e.ended_at AS at,
               (e.detail->>'connect_ms')::real AS connect_ms, e.detail->'tcp_info' AS ti
        FROM ingest_events e
        WHERE e.kind = 'tcp' AND e.detail->>'phase' = 'connect'
          AND (e.source_id, e.started_at) IN (SELECT s.source_id, s.conn FROM snaps s)
        ORDER BY e.source_id, e.started_at, e.ended_at
    ),
    groups AS (
        SELECT a.addr, dense_rank() OVER (ORDER BY min(a.conn), a.addr)::integer AS g
        FROM conn_addr a GROUP BY a.addr
    ),
    last_conn AS (
        SELECT DISTINCT ON (a.source_id) a.source_id, a.addr, a.ti
        FROM conn_addr a ORDER BY a.source_id, a.conn DESC
    ),
    per_conn AS (  -- each connection's counters at its last snapshot in the window
        SELECT DISTINCT ON (s.source_id, s.conn) s.source_id, s.conn, s.ti
        FROM snaps s ORDER BY s.source_id, s.conn, s.at DESC
    ),
    agg AS (
        SELECT s.source_id,
               count(DISTINCT s.conn)::integer AS connections,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY (s.ti->>'rtt')::real) / 1000 AS rtt_p50,
               min(NULLIF((s.ti->>'min_rtt')::real, 0)) / 1000 AS rtt_min,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY (s.ti->>'rttvar')::real) / 1000 AS rttvar_p50,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'eof')::integer AS ends_eof,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'reset')::integer AS ends_reset,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'timeout')::integer AS ends_timeout,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'no_response')::integer AS ends_no_response,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'shutdown')::integer AS ends_shutdown,
               count(*) FILTER (WHERE connection_end_class(s.detail->>'end') = 'other')::integer AS ends_other,
               max(s.at) AS last_snapshot
        FROM snaps s GROUP BY s.source_id
    ),
    counters AS (
        SELECT p.source_id,
               sum((p.ti->>'segs_out')::bigint) AS segs_out, sum((p.ti->>'segs_in')::bigint) AS segs_in,
               sum((p.ti->>'total_retrans')::bigint) AS retrans, sum((p.ti->>'total_rto')::bigint) AS rto,
               sum((p.ti->>'reord_seen')::bigint) AS reord_seen, sum((p.ti->>'dsack_dups')::bigint) AS dsack_dups
        FROM per_conn p GROUP BY p.source_id
    ),
    addr_stats AS (
        SELECT a.source_id, count(DISTINCT a.addr)::integer AS addresses,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY a.connect_ms) AS connect_p50
        FROM conn_addr a GROUP BY a.source_id
    )
    SELECT src.id, src.name, src.site, src.replica, agg.connections, st.addresses, g.g,
           o.asn, o.as_name, o.provider, o.region, o.service,
           (l.ti->>'snd_wscale')::integer, (l.ti->>'options')::integer, (l.ti->>'snd_mss')::integer,
           (l.ti->>'pmtu')::integer,
           agg.rtt_p50::real, agg.rtt_min::real, agg.rttvar_p50::real,
           c.segs_out, c.segs_in, c.retrans, c.rto, c.reord_seen, c.dsack_dups,
           st.connect_p50::real, agg.ends_eof, agg.ends_reset, agg.ends_timeout, agg.ends_no_response,
           agg.ends_shutdown, agg.ends_other, agg.last_snapshot
    FROM agg
    JOIN sources src ON src.id = agg.source_id
    LEFT JOIN counters c ON c.source_id = agg.source_id
    LEFT JOIN addr_stats st ON st.source_id = agg.source_id
    LEFT JOIN last_conn l ON l.source_id = agg.source_id
    LEFT JOIN groups g ON g.addr = l.addr
    LEFT JOIN address_owners o ON o.addr = l.addr
    ORDER BY src.name, src.site, src.replica
$$;
REVOKE ALL ON FUNCTION connection_facts(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION connection_facts(timestamptz, timestamptz) TO stratum_backend, stratum_web;

-- connection_unmeasured(from, to): feeds collecting through a VPN or a relay (sources.kind) with a collector event
-- recorded in [from, to): their TCP connection is to the tunnel or the miner, so connection_facts() has no row for them.
CREATE FUNCTION connection_unmeasured(p_from timestamptz, p_to timestamptz) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT count(*)::integer FROM sources s
    WHERE s.kind IN ('vpn', 'relay')
      AND EXISTS (SELECT 1 FROM ingest_events e
                  WHERE e.source_id = s.id AND e.ended_at >= p_from AND e.started_at < p_to)
$$;
REVOKE ALL ON FUNCTION connection_unmeasured(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION connection_unmeasured(timestamptz, timestamptz) TO stratum_backend, stratum_web;

-- migrate:down
DROP FUNCTION connection_unmeasured(timestamptz, timestamptz);
DROP FUNCTION connection_facts(timestamptz, timestamptz);
DROP FUNCTION connection_end_class(text);
DROP FUNCTION connection_addr(text);
DROP INDEX ingest_events_tcp_ended;
DROP TABLE address_owners;
