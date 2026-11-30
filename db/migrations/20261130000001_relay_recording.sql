-- migrate:up
-- What a miner does through a relay collector (--enable-stratum-client), and a label for a source's kind (#352).
--
-- sources.kind: an optional label a collector registers with its source (--source-kind, e.g. 'relay'), so sources
-- of one pool and site that collect differently can be told apart at read time. NULL = not labelled (every source
-- before this migration, and every collector run without the flag). (name, site, replica) stays the key, so a
-- labelled collector next to unlabelled ones of the same pool uses its own replica name. A labelled collector whose
-- kind differs from its existing source's (or finds it unlabelled) refuses to write rather than relabel that
-- source's rows. An unlabelled collector doesn't check (it runs the upsert it always has).
ALTER TABLE sources ADD COLUMN kind text CHECK (kind <> '');
COMMENT ON COLUMN sources.kind IS
    'Optional label of how this source collects (collector --source-kind), e.g. relay; NULL = not labelled.';

-- Three more collector facts in ingest_events, written by relay collectors (and configure by a collector that sends
-- one itself). templates is 0 for all three.
--   share      : one mining.submit from the miner. started_at = received from the miner, ended_at = the pool's reply
--                (= started_at without one). detail {"job_id", "result": "accepted" | "rejected" | "no_reply",
--                "error": the pool's error as sent (rejected only; may be null)}. no_reply: no reply within 60 s, or
--                the session ended first. The worker name is not stored.
--                A submit whose id is null (or not a number or string) can't be matched to a reply and is neither
--                recorded nor counted.
--   difficulty : a mining.set_difficulty from the pool. started_at = ended_at = received, detail {"difficulty"}: an
--                integer as a JSON number, anything else (e.g. a float) as its JSON text.
--   configure  : a mining.configure request and the pool's reply. started_at = request sent, ended_at = reply (=
--                started_at without one). detail {"by": "miner" | "collector", "params", "replied", "result",
--                "error"}.
-- A relay session's record (kind 'session') also gains "end_cause" ("miner_closed", "pool_closed", "error",
-- "shutdown") and share totals ("submits", "accepted", "rejected", "no_reply") to reconcile the share rows with.
ALTER TABLE ingest_events DROP CONSTRAINT ingest_events_kind_check;
ALTER TABLE ingest_events ADD CONSTRAINT ingest_events_kind_check
    CHECK (kind IN ('burst', 'sink_overflow', 'start', 'session', 'extranonce', 'share', 'difficulty', 'configure'));

-- migrate:down
-- Removes the share/difficulty/configure rows: the old constraint can't hold them. Fails (on purpose) while a source
-- is labelled: dropping the label would mix its rows with unlabelled sources'.
DELETE FROM ingest_events WHERE kind IN ('share', 'difficulty', 'configure');
ALTER TABLE ingest_events DROP CONSTRAINT ingest_events_kind_check;
ALTER TABLE ingest_events ADD CONSTRAINT ingest_events_kind_check
    CHECK (kind IN ('burst', 'sink_overflow', 'start', 'session', 'extranonce'));
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM sources WHERE kind IS NOT NULL) THEN
        RAISE EXCEPTION 'sources.kind is set on some sources; clear it first if dropping the labels is intended';
    END IF;
END $$;
ALTER TABLE sources DROP COLUMN kind;
