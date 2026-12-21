-- migrate:up
-- One more collector fact in ingest_events: tcp, the kernel's view of a direct pool connection (collector-go
-- conninfo.go, on when the collector runs with --tcp-info-interval > 0; never through a SOCKS proxy, where the
-- socket is to the proxy). started_at = the connection's connect time (= its session record's started_at),
-- ended_at = when the snapshot was taken, templates 0. detail:
--   phase     "connect" (right after the TCP connect), "sample" (every --tcp-info-interval) or "end" (just
--             before the collector closes the socket)
--   tcp_info  every field of the socket's struct tcp_info the kernel filled in, named as in linux/tcp.h without
--             tcpi_ (rtt, rttvar, min_rtt in µs; pmtu, snd_mss, rcv_mss, advmss; options; snd_wscale, rcv_wscale;
--             retrans, total_retrans, lost, reordering, reord_seen, dsack_dups; snd_wnd, rcv_wnd, snd_cwnd;
--             bytes_received, segs_in, ...); "len" = bytes the kernel returned
--   connect only: remote_addr, local_addr, connect_ms (the TCP connect), dns {"addrs", "cname"} (or {"error"}):
--             what the pool's host name resolved to a moment later
--   end only: end, why the connection ended ("shutdown" or the error), as in the session record
-- The addresses are collection details: read them for research, never publish them.
ALTER TABLE ingest_events DROP CONSTRAINT ingest_events_kind_check;
ALTER TABLE ingest_events ADD CONSTRAINT ingest_events_kind_check
    CHECK (kind IN ('burst', 'sink_overflow', 'start', 'session', 'extranonce', 'share', 'difficulty', 'configure',
                    'tcp'));

-- migrate:down
-- Removes the tcp rows: the old constraint can't hold them.
DELETE FROM ingest_events WHERE kind = 'tcp';
ALTER TABLE ingest_events DROP CONSTRAINT ingest_events_kind_check;
ALTER TABLE ingest_events ADD CONSTRAINT ingest_events_kind_check
    CHECK (kind IN ('burst', 'sink_overflow', 'start', 'session', 'extranonce', 'share', 'difficulty', 'configure'));
