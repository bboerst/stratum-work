package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Port of collector/pgsink.py: convert each document losslessly (toRow) and write it to `templates` from a background
// goroutine with a bounded drop-oldest queue, so collection never waits on the database and a database outage never
// stalls or crashes the collector. Every template goes to `templates`, whatever its chain or height: classification
// happens at read time from stored facts (docs/design/one-templates-table.md), so a wrong tip can't misfile a row.

type PGConfig struct {
	Host, Port, Database, User, Password, SSLMode, Site, Replica string
	Kind                                                         string // sources.kind label; "" = none (unlabelled)
	ConnectTimeout                                               time.Duration
}

// pgConn is what the sink needs from a database connection (a fake in tests).
type pgConn interface {
	UpsertSource(ctx context.Context, name, site, replica, kind, stratumURL string) (int16, error)
	WriteBatch(ctx context.Context, rows [][]any) error
	WriteRejects(ctx context.Context, rows [][]any) error
	WriteEvents(ctx context.Context, rows [][]any) error
	Close()
}

type PostgresSink struct {
	cfg           PGConfig
	sourceName    string
	stratumURL    string
	maxQueue      int
	batchSize     int
	statsInterval time.Duration
	connect       func(ctx context.Context, cfg PGConfig) (pgConn, error)
	log           *slog.Logger

	mu     sync.Mutex
	notify chan struct{}
	queue  []*Document
	stop   bool
	// Quarantine (quarantine.go): rows for templates_rejected, bounded and written separately from templates, so
	// a problem there (the table not migrated yet, a bad row) can never block or lose templates.
	rejQ        []rejectRow
	maxRejQueue int
	quar        quarantine
	// Ingest events (burst.go): episodes worth analyzing, connection lifecycle, relay shares, and template drops
	// when the queue overflows. Bounded separately and retried across reconnects like templates: a relay records
	// one event per share, so its queue must ride out a longer outage.
	evQ           []IngestEvent
	maxEvQueue    int
	overflowStart time.Time
	overflowEnd   time.Time
	overflowCount int
	wake          time.Duration // periodic wake-up, so a quarantine window closes even when nothing arrives
	retryBase     time.Duration // initial backoff after a DB error (default 1s; overridable in tests)
	stats         map[string]int64
	stopCh        chan struct{}
	done          chan struct{}

	conn     pgConn
	sourceID int16
}

// dropped_invalid: not storable as a template; such a document is quarantined (rejected), not silently lost.
var pgStatKeys = []string{"submitted", "written", "dropped_queue_full", "dropped_invalid", "db_errors",
	"rejected", "rejects_written", "rejects_suppressed", "rejects_dropped", "rejects_db_errors",
	"events", "events_written", "events_dropped", "events_db_errors"}

func NewPostgresSink(cfg PGConfig, sourceName, stratumURL string, log *slog.Logger) *PostgresSink {
	s := &PostgresSink{cfg: cfg, sourceName: sourceName, stratumURL: stratumURL, maxQueue: 10_000,
		batchSize: 500, statsInterval: 10 * time.Minute, connect: pgxConnect, log: log, stats: map[string]int64{},
		notify: make(chan struct{}, 1), stopCh: make(chan struct{}), done: make(chan struct{}), maxRejQueue: 1000,
		maxEvQueue: 10_000, quar: quarantine{b: defaultQuarantineBudget}, wake: time.Minute, retryBase: time.Second}
	for _, k := range pgStatKeys {
		s.stats[k] = 0
	}
	return s
}

func (s *PostgresSink) signal() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *PostgresSink) Start() *PostgresSink {
	go s.run()
	go func() {
		t := time.NewTicker(s.wake)
		defer t.Stop()
		for {
			select {
			case <-s.done:
				return
			case <-t.C:
				s.mu.Lock()
				s.enqueueRejectsLocked(s.quar.expire(time.Now()))
				s.flushOverflowLocked()
				s.mu.Unlock()
				s.signal()
			}
		}
	}()
	return s
}

// SubmitReject quarantines a message that can't be stored as a template (quarantine.go). Never blocks on I/O:
// the budget decides what's kept, and the queue drops its oldest rows when full (counted).
func (s *PostgresSink) SubmitReject(r Rejection) {
	s.mu.Lock()
	rows, suppressed := s.quar.admit(r, time.Now())
	s.stats["rejected"]++
	if suppressed {
		s.stats["rejects_suppressed"]++
	}
	s.enqueueRejectsLocked(rows)
	s.mu.Unlock()
	s.signal()
}

// SubmitEvent queues an ingest event (never blocks; bounded like the quarantine).
func (s *PostgresSink) SubmitEvent(e IngestEvent) {
	s.mu.Lock()
	s.stats["events"]++
	s.enqueueEventsLocked([]IngestEvent{e})
	s.mu.Unlock()
	s.signal()
}

func (s *PostgresSink) enqueueEventsLocked(evs []IngestEvent) {
	if s.maxEvQueue <= 0 {
		s.stats["events_dropped"] += int64(len(evs))
		return
	}
	for _, e := range evs {
		if len(s.evQ) >= s.maxEvQueue {
			s.evQ[0] = IngestEvent{}
			s.evQ = s.evQ[1:]
			s.stats["events_dropped"]++
		}
		s.evQ = append(s.evQ, e)
	}
}

// noteOverflowLocked records templates the queue had to drop (data loss, so it's an event, not just a counter).
func (s *PostgresSink) noteOverflowLocked(n int) {
	now := time.Now()
	if s.overflowCount == 0 {
		s.overflowStart = now
	}
	s.overflowEnd = now
	s.overflowCount += n
}

// flushOverflowLocked turns the drops since the last flush into one sink_overflow event.
func (s *PostgresSink) flushOverflowLocked() {
	if s.overflowCount == 0 {
		return
	}
	s.stats["events"]++
	s.enqueueEventsLocked([]IngestEvent{{Kind: "sink_overflow", Start: s.overflowStart, End: s.overflowEnd,
		Templates: s.overflowCount, Detail: map[string]any{"max_queue": s.maxQueue}}})
	s.overflowCount = 0
}

func (s *PostgresSink) enqueueRejectsLocked(rows []rejectRow) {
	for _, r := range rows {
		if len(s.rejQ) >= s.maxRejQueue {
			s.rejQ = s.rejQ[1:]
			s.stats["rejects_dropped"]++
		}
		s.rejQ = append(s.rejQ, r)
	}
}

// Submit queues a document. Never blocks on I/O; drops (and counts) the oldest when the queue is full.
func (s *PostgresSink) Submit(d *Document) {
	s.mu.Lock()
	if len(s.queue) >= s.maxQueue {
		s.queue[0] = nil
		s.queue = s.queue[1:]
		s.stats["dropped_queue_full"]++
		s.noteOverflowLocked(1)
	}
	s.queue = append(s.queue, d)
	s.stats["submitted"]++
	s.mu.Unlock()
	s.signal()
}

func (s *PostgresSink) Queued() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.queue)
}

func (s *PostgresSink) QueuedEvents() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.evQ)
}

func (s *PostgresSink) Stats() map[string]int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]int64, len(s.stats))
	for k, v := range s.stats {
		out[k] = v
	}
	return out
}

func (s *PostgresSink) count(k string, n int) {
	s.mu.Lock()
	s.stats[k] += int64(n)
	s.mu.Unlock()
}

// Close stops the worker after a best-effort flush of what's queued (waits at most timeout).
func (s *PostgresSink) Close(timeout time.Duration) {
	s.mu.Lock()
	if !s.stop {
		s.stop = true
		if s.stopCh != nil {
			close(s.stopCh)
		}
	}
	s.mu.Unlock()
	s.signal()
	select {
	case <-s.done:
	case <-time.After(timeout):
	}
}

// takeWork waits for templates, quarantine rows, or ingest events ready to write (now >= evNextRetry), or a stop.
// Templates and rejects are always taken immediately even while event writes are backing off; when only events are
// waiting for evNextRetry, arriving templates or rejects wake takeWork immediately. ok is false once stopped with
// nothing left to flush.
func (s *PostgresSink) takeWork(evNextRetry time.Time) (batch []*Document, rejects []rejectRow, events []IngestEvent, ok bool) {
	for {
		s.mu.Lock()
		if s.stop && len(s.queue) == 0 {
			s.enqueueRejectsLocked(s.quar.expire(time.Now().Add(s.quar.b.Window))) // flush a pending summary
			s.flushOverflowLocked()
		}
		now := time.Now()
		evReady := len(s.evQ) > 0 && (evNextRetry.IsZero() || !now.Before(evNextRetry))
		if len(s.queue) > 0 || len(s.rejQ) > 0 || evReady {
			n := min(s.batchSize, len(s.queue))
			if n > 0 {
				batch = append([]*Document(nil), s.queue[:n]...)
				clear(s.queue[:n])
				s.queue = s.queue[n:]
				if len(s.queue) == 0 {
					s.queue = nil
				}
			}
			rejects, s.rejQ = s.rejQ, nil
			if evReady {
				en := min(s.batchSize, len(s.evQ))
				events = append([]IngestEvent(nil), s.evQ[:en]...)
				clear(s.evQ[:en])
				s.evQ = s.evQ[en:]
				if len(s.evQ) == 0 {
					s.evQ = nil
				}
			}
			s.mu.Unlock()
			return batch, rejects, events, true
		}
		if s.stop {
			s.mu.Unlock()
			return nil, nil, nil, false
		}
		waitEv := len(s.evQ) > 0 && !evNextRetry.IsZero()
		var delay time.Duration
		if waitEv {
			delay = evNextRetry.Sub(now)
		}
		s.mu.Unlock()

		if waitEv {
			t := time.NewTimer(delay)
			select {
			case <-s.notify:
				t.Stop()
			case <-s.stopCh:
				t.Stop()
			case <-t.C:
			}
		} else {
			select {
			case <-s.notify:
			case <-s.stopCh:
			}
		}
	}
}

// requeueEvents puts events back at the front after a write or connection failure (bounded; oldest dropped if full).
func (s *PostgresSink) requeueEvents(evs []IngestEvent) {
	if len(evs) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	pending := s.evQ
	if s.maxEvQueue > 0 {
		s.evQ = make([]IngestEvent, 0, min(len(evs)+len(pending), s.maxEvQueue))
	} else {
		s.evQ = nil
	}
	s.enqueueEventsLocked(evs)
	s.enqueueEventsLocked(pending)
}

// requeueRejects puts quarantine rows back (newest kept within the bound) after a connection failure.
func (s *PostgresSink) requeueRejects(rows []rejectRow) {
	if len(rows) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	pending := s.rejQ
	s.rejQ = nil
	s.enqueueRejectsLocked(rows)
	s.enqueueRejectsLocked(pending)
}

// requeueFront puts a failed batch back at the front, keeping the newest entries if the queue can't hold all.
func (s *PostgresSink) requeueFront(b []*Document) {
	if len(b) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room := s.maxQueue - len(s.queue)
	if room < len(b) {
		s.stats["dropped_queue_full"] += int64(len(b) - max(room, 0))
		s.noteOverflowLocked(len(b) - max(room, 0))
		b = b[len(b)-max(room, 0):]
	}
	s.queue = append(append(make([]*Document, 0, len(b)+len(s.queue)), b...), s.queue...)
}

func (s *PostgresSink) disconnect() {
	if s.conn != nil {
		s.conn.Close()
		s.conn = nil
	}
}

func (s *PostgresSink) ensureConnected(ctx context.Context) error {
	if s.conn != nil {
		return nil
	}
	conn, err := s.connect(ctx, s.cfg)
	if err != nil {
		return err
	}
	id, err := conn.UpsertSource(ctx, s.sourceName, s.cfg.Site, s.cfg.Replica, s.cfg.Kind, s.stratumURL)
	if err != nil {
		conn.Close()
		return err
	}
	s.conn, s.sourceID = conn, id
	s.log.Info("postgres sink connected", "host", s.cfg.Host, "port", s.cfg.Port, "db", s.cfg.Database,
		"user", s.cfg.User, "source", s.sourceName, "site", s.cfg.Site, "replica", s.cfg.Replica, "kind", s.cfg.Kind, "source_id", id)
	return nil
}

func (s *PostgresSink) write(ctx context.Context, batch []*Document) error {
	if err := s.ensureConnected(ctx); err != nil {
		return err
	}
	var rows [][]any
	for _, d := range batch {
		row, err := toRow(d, s.sourceID)
		if err != nil {
			s.count("dropped_invalid", 1)
			s.log.Warn("postgres sink: template not storable, quarantined", "job_id", truncate(pyStrOf(d.Params[pJobID]), 64),
				"err", err)
			s.SubmitReject(Rejection{TsNs: d.TsNs, Stage: "row", Reason: err.Error(),
				Raw: pyDumps(pyValue{kind: pyList, items: d.Params[:]})})
			continue
		}
		rows = append(rows, row.values())
	}
	if err := s.conn.WriteBatch(ctx, rows); err != nil {
		return err
	}
	s.count("written", len(rows))
	return nil
}

// writeRejects stores quarantine rows in their own statement. On failure they're dropped and counted, never
// retried in a loop: the templates already committed, and a missing table (an older schema) must not stall them.
func (s *PostgresSink) writeRejects(ctx context.Context, rows []rejectRow) {
	if len(rows) == 0 {
		return
	}
	vals := make([][]any, len(rows))
	for i, r := range rows {
		vals[i] = r.values(s.sourceID)
	}
	if err := s.conn.WriteRejects(ctx, vals); err != nil {
		s.count("rejects_db_errors", 1)
		s.count("rejects_dropped", len(rows))
		s.log.Warn("postgres sink: could not store quarantined messages", "rows", len(rows), "err", err)
		return
	}
	s.count("rejects_written", len(rows))
}

// writeEvents stores ingest events in their own statement and returns any DB error so run() can reconnect,
// requeue the failed events, and retry with backoff like template writes.
func (s *PostgresSink) writeEvents(ctx context.Context, evs []IngestEvent) error {
	if len(evs) == 0 {
		return nil
	}
	vals := make([][]any, len(evs))
	for i, e := range evs {
		vals[i] = e.values(s.sourceID)
	}
	if err := s.conn.WriteEvents(ctx, vals); err != nil {
		s.count("events_db_errors", 1)
		return err
	}
	s.count("events_written", len(evs))
	return nil
}

func (s *PostgresSink) waitBackoff(d time.Duration) bool {
	s.mu.Lock()
	stopping := s.stop
	s.mu.Unlock()
	if stopping {
		return false
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-s.stopCh:
		return false
	case <-t.C:
		return true
	}
}

func (s *PostgresSink) logStats() {
	s.log.Info("postgres sink stats", "stats", fmtStats(s.Stats(), pgStatKeys), "queued", s.Queued())
}

func fmtStats(m map[string]int64, keys []string) string {
	out := "{"
	for i, k := range keys {
		if i > 0 {
			out += ", "
		}
		out += "'" + k + "': " + strconv.FormatInt(m[k], 10)
	}
	return out + "}"
}

func (s *PostgresSink) run() {
	defer close(s.done)
	defer s.disconnect()
	ctx := context.Background()
	base := s.retryBase
	if base <= 0 {
		base = time.Second
	}
	backoff := base
	evBackoff := base
	var evNextRetry time.Time
	lastStats := time.Now()
	for {
		if time.Since(lastStats) >= s.statsInterval {
			lastStats = time.Now()
			s.logStats()
		}
		batch, rejects, events, ok := s.takeWork(evNextRetry)
		if !ok {
			return // stopped and drained
		}
		wctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		var err error
		if len(batch) > 0 {
			err = s.write(wctx, batch)
		} else {
			err = s.ensureConnected(wctx)
		}
		if err != nil {
			cancel()
			s.count("db_errors", 1)
			s.log.Error("postgres sink write failed, retrying", "queued", len(batch)+s.Queued(), "in", backoff, "err", err)
			s.disconnect()
			s.requeueFront(batch)
			s.requeueRejects(rejects)
			s.requeueEvents(events)
			if !s.waitBackoff(backoff) {
				return
			}
			backoff = min(backoff*2, 60*time.Second)
			continue
		}
		backoff = base
		s.writeRejects(wctx, rejects)
		var evErr error
		if len(events) > 0 {
			evErr = s.writeEvents(wctx, events)
		}
		cancel()
		if evErr != nil {
			// Templates in batch already committed: requeue only the failed events, disconnect so a broken
			// session (e.g. 57P01) gets a fresh connection, and back off events independently without stalling
			// subsequent template writes.
			s.log.Error("postgres sink ingest events write failed, retrying", "rows", len(events),
				"queued_events", len(events)+s.QueuedEvents(), "in", evBackoff, "err", evErr)
			s.disconnect()
			s.requeueEvents(events)
			evNextRetry = time.Now().Add(evBackoff)
			evBackoff = min(evBackoff*2, 60*time.Second)
			continue
		}
		if len(events) > 0 {
			evBackoff = base
			evNextRetry = time.Time{}
		}
	}
}

// ── pgx implementation ───────────────────────────────────────────────────────────────────────────────────────────

type pgxConn struct{ c *pgx.Conn }

func pgxConnect(ctx context.Context, cfg PGConfig) (pgConn, error) {
	// Keyword DSN without the password (set on the config), so a connection error can never echo it. sslmode has
	// libpq semantics (prefer / require / verify-full / disable), like the Python sink.
	if _, err := strconv.Atoi(cfg.Port); err != nil {
		return nil, fmt.Errorf("invalid PG_PORT %q", cfg.Port)
	}
	cc, err := pgx.ParseConfig(fmt.Sprintf("host=%s port=%s dbname=%s user=%s sslmode=%s",
		dsnQuote(cfg.Host), cfg.Port, dsnQuote(cfg.Database), dsnQuote(cfg.User), dsnQuote(cfg.SSLMode)))
	if err != nil {
		return nil, errors.New("invalid Postgres settings") // never echo the DSN
	}
	cc.Password = cfg.Password
	cc.RuntimeParams["application_name"] = "stratum-work-collector-go"
	cc.ConnectTimeout = cfg.ConnectTimeout
	conn, err := pgx.ConnectConfig(ctx, cc)
	if err != nil {
		return nil, err
	}
	// The enum column latency_method needs its type registered for binary COPY. Not the chain enum: nothing writes
	// it any more, and the migration that drops templates_other drops the type, so loading it would fail to connect.
	typ, err := conn.LoadType(ctx, "latency_method")
	if err != nil {
		_ = conn.Close(ctx)
		return nil, fmt.Errorf("loading type latency_method: %w", err)
	}
	conn.TypeMap().RegisterType(typ)
	return &pgxConn{conn}, nil
}

func dsnQuote(s string) string {
	q := "'"
	for _, r := range s {
		if r == '\'' || r == '\\' {
			q += `\`
		}
		q += string(r)
	}
	return q + "'"
}

// UpsertSource registers the source and returns its id. Without a kind it runs the statement it always has (so it
// works on a schema without sources.kind, and doesn't look at the column). With one, a new source gets that kind,
// and an existing source with another kind (or none) is refused and left unchanged: relabelling it would mix two
// kinds of collection under one label.
func (p *pgxConn) UpsertSource(ctx context.Context, name, site, replica, kind, stratumURL string) (int16, error) {
	var id int16
	if kind == "" {
		err := p.c.QueryRow(ctx, `INSERT INTO sources (name, site, replica, stratum_url) VALUES ($1, $2, $3, $4)
		ON CONFLICT (name, site, replica) DO UPDATE SET stratum_url = EXCLUDED.stratum_url RETURNING id`,
			name, site, replica, stratumURL).Scan(&id)
		return id, err
	}
	err := p.c.QueryRow(ctx, `INSERT INTO sources (name, site, replica, kind, stratum_url) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (name, site, replica) DO UPDATE SET stratum_url = EXCLUDED.stratum_url
		WHERE sources.kind IS NOT DISTINCT FROM EXCLUDED.kind RETURNING id`,
		name, site, replica, kind, stratumURL).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		var have *string
		_ = p.c.QueryRow(ctx, `SELECT kind FROM sources WHERE name = $1 AND site = $2 AND replica = $3`,
			name, site, replica).Scan(&have)
		h := "none"
		if have != nil {
			h = *have
		}
		return 0, fmt.Errorf("source %s/%s/%s exists with kind %s, not %s: use another --collector-replica", name, site,
			replica, h, kind)
	}
	return id, err
}

// WriteBatch copies the rows into templates. One COPY is one statement, so it's atomic without a transaction.
func (p *pgxConn) WriteBatch(ctx context.Context, rows [][]any) error {
	if len(rows) == 0 {
		return nil
	}
	_, err := p.c.CopyFrom(ctx, pgx.Identifier{"templates"}, pgColumns, pgx.CopyFromRows(rows))
	return err
}

func (p *pgxConn) WriteRejects(ctx context.Context, rows [][]any) error {
	_, err := p.c.CopyFrom(ctx, pgx.Identifier{"templates_rejected"}, rejectColumns, pgx.CopyFromRows(rows))
	return err
}

func (p *pgxConn) WriteEvents(ctx context.Context, rows [][]any) error {
	_, err := p.c.CopyFrom(ctx, pgx.Identifier{"ingest_events"}, eventColumns, pgx.CopyFromRows(rows))
	return err
}

func (p *pgxConn) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = p.c.Close(ctx)
}
