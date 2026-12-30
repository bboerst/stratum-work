package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"github.com/btcsuite/btcd/btcec/v2"
	"log/slog"
	"math"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Stratum v1 client for one pool (Python: Watcher in collector/main.py).
//
// Receipt timestamps: the time of the read that completed a line (kernel receive timestamp when available, else
// the clock right after the read returned, Python's method). Every line completed by the same read shares it.
//
// The read loop only reads, parses and hands documents off without blocking: latency probes and keep-alives are
// sent from their own goroutine (their responses are matched by id in the read loop), and the sinks take documents
// through bounded drop-oldest queues.

const maxLineBytes = 4 << 20 // a mining.notify is a few KB; a pool that sends 4 MiB without a newline is broken

// errLineTooLong is a line over maxLineBytes; it keeps the start of the data for the quarantine.
type errLineTooLong struct {
	n      int
	prefix []byte
}

func (e *errLineTooLong) Error() string { return fmt.Sprintf("no newline in %d bytes", e.n) }

type line struct {
	b    []byte
	ts   int64 // receipt time, ns since the epoch (kernel if available)
	app  int64 // clock after the read returned, ns since the epoch
	mono int64 // monotonic ns after the read returned (latency RTTs, like Python's last_recv_monotonic_ns)
}

type lineReader struct {
	conn  net.Conn
	rx    *rxConn
	buf   []byte
	chunk []byte
	last  line // timestamps of the most recent read
}

func newLineReader(c net.Conn) *lineReader {
	return &lineReader{conn: c, rx: newRxConn(c), chunk: make([]byte, 4096)}
}

// next returns the next non-empty line (without the newline). It reads only when no complete line is buffered, so
// a line's timestamps are those of the read that completed it.
func (r *lineReader) next(deadline time.Time) (line, error) {
	for {
		if i := bytes.IndexByte(r.buf, '\n'); i >= 0 {
			b := r.buf[:i]
			r.buf = r.buf[i+1:]
			if len(b) == 0 {
				continue
			}
			l := r.last
			l.b = append([]byte(nil), b...)
			return l, nil
		}
		if len(r.buf) > maxLineBytes {
			return line{}, &errLineTooLong{n: len(r.buf), prefix: append([]byte{}, r.buf[:256<<10]...)}
		}
		if len(r.buf) == 0 {
			r.buf = r.chunk[:0:0] // release the backing array once drained
		}
		_ = r.conn.SetReadDeadline(deadline)
		var n int
		var kts int64
		var err error
		if r.rx != nil {
			n, kts, err = r.rx.read(r.chunk)
		} else {
			n, err = r.conn.Read(r.chunk)
		}
		now := time.Now()
		if n > 0 {
			r.buf = append(r.buf, r.chunk[:n]...)
			r.last = line{ts: now.UnixNano(), app: now.UnixNano(), mono: monoNs()}
			if kts > 0 {
				r.last.ts = kts
			}
		}
		if err != nil {
			if n > 0 {
				continue
			}
			return line{}, err
		}
	}
}

type StratumConfig struct {
	URL               string
	UserPass          string
	UserAgent         *string // nil = omit the identifier
	PoolName          string
	Site, Replica     string // this collector's identity, added to the live (RabbitMQ) message; "" = omitted
	UseProxy          bool
	ProxyHost         string
	ProxyPort         int
	HandshakeTimeout  time.Duration // TCP/SOCKS connect and each handshake round trip (#146)
	ReadTimeout       time.Duration // steady-state read timeout (Python: 600 s)
	NotifyTimeout     time.Duration // steady-state max time without a template even when non-notify traffic arrives; 0 disables
	RelayMinerTimeout time.Duration // relay mode: max time without data from the miner before ending the session; 0 disables
	RetryDelay        time.Duration // between connection attempts (Python: 5 s)
	StartDelay        time.Duration // before the first connection (replica stagger; 0 = none)
	ProbeInterval     time.Duration // latency probes; 0 disables
	WarmupProbes      int           // initial direct-TCP probes after connect/reconnect to converge TCP_INFO.tcpi_rtt; 0 disables
	WarmupInterval    time.Duration // interval between warmup probes (capped by ProbeInterval); 0 disables
	KeepAlive         bool          // re-subscribe every KeepAliveEvery
	KeepAliveEvery    time.Duration
	TCPInfoEvery      time.Duration // TCP connection facts in ingest_events (conninfo.go); 0 disables
	// Configure, when set, is sent as mining.configure's params before mining.subscribe on every connection
	// (e.g. version rolling), and recorded with the pool's reply in ingest_events (kind "configure"). nil = not sent.
	Configure *pyValue
}

type Collector struct {
	cfg     StratumConfig
	host    string
	port    int
	log     *slog.Logger
	tracker *LatencyTracker
	metrics *Metrics
	emit    func(*Document) // non-blocking hand-off to the sinks
	// Reject quarantines what the pool sent that can't be stored as a template (quarantine.go); nil = log only.
	// Must not block (PostgresSink.SubmitReject).
	Reject func(Rejection)
	// Bursts detects burst episodes; Event receives them and the session records (PostgresSink.SubmitEvent).
	// Either may be nil.
	Bursts *BurstDetector
	Event  func(IngestEvent)
	// Templates received in the current connection, for its session record (read-goroutine state).
	sessionTemplates int
	// When the current session last received a valid template (or subscribed, if none yet); read-goroutine state.
	lastNotify time.Time

	sendMu sync.Mutex
	nextID int64
	conn   net.Conn // current pool connection, nil between connections (guarded by sendMu)

	// Read-goroutine state (Python Watcher attributes).
	extranonce1 pyValue
	extranonce2 pyValue
	// The last re-subscribe response recorded on this connection (extranonce.go); reset on every connect.
	lastResub *[2]pyValue
	// sv2Authority is the pool's authority key for a stratum2+tcp URL (sv2.go); nil for Stratum V1.
	sv2Authority *btcec.PublicKey
}

func parseStratumURL(raw string) (string, int, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", 0, err
	}
	if u.Scheme != "stratum+tcp" {
		return "", 0, fmt.Errorf("unrecognized scheme %s, only 'stratum+tcp' is allowed", u.Scheme)
	}
	if u.Hostname() == "" {
		return "", 0, errors.New("no hostname provided")
	}
	if u.Port() == "" {
		return "", 0, errors.New("no port provided")
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port < 0 || port > 65535 {
		return "", 0, fmt.Errorf("invalid port %q", u.Port())
	}
	if u.Path != "" {
		return "", 0, fmt.Errorf("URL has a path %s, this is not valid", u.Path)
	}
	return u.Hostname(), port, nil
}

func NewCollector(cfg StratumConfig, log *slog.Logger, m *Metrics, emit func(*Document)) (*Collector, error) {
	var host string
	var port int
	var authority *btcec.PublicKey
	var err error
	if isSV2URL(cfg.URL) {
		host, port, authority, err = parseSV2URL(cfg.URL)
	} else {
		host, port, err = parseStratumURL(cfg.URL)
	}
	if err != nil {
		return nil, err
	}
	c := &Collector{cfg: cfg, host: host, port: port, log: log, metrics: m, emit: emit, nextID: 1,
		tracker: NewLatencyTracker(cfg.UseProxy), sv2Authority: authority}
	c.resetExtranonce()
	return c, nil
}

func (c *Collector) resetExtranonce() {
	c.extranonce1 = pyValue{kind: pyNull}
	c.extranonce2 = pyIntOf(-1)
}

func (c *Collector) subscribeParams() pyValue {
	p := pyValue{kind: pyList, items: []pyValue{}}
	if c.cfg.UserAgent != nil {
		p.items = append(p.items, pyString(*c.cfg.UserAgent))
	}
	return p
}

func (c *Collector) authorizeParams() pyValue {
	p := pyValue{kind: pyList}
	for _, s := range strings.Split(c.cfg.UserPass, ":") { // Python: userpass.split(":")
		p.items = append(p.items, pyString(s))
	}
	return p
}

func (c *Collector) dial(ctx context.Context) (net.Conn, error) {
	if c.cfg.UseProxy {
		proxy := net.JoinHostPort(c.cfg.ProxyHost, strconv.Itoa(c.cfg.ProxyPort))
		return dialSOCKS5(ctx, proxy, c.host, c.port, c.cfg.HandshakeTimeout)
	}
	d := net.Dialer{Timeout: c.cfg.HandshakeTimeout}
	return d.DialContext(ctx, "tcp", net.JoinHostPort(c.host, strconv.Itoa(c.port)))
}

func (c *Collector) setConn(conn net.Conn) {
	c.sendMu.Lock()
	c.conn = conn
	c.sendMu.Unlock()
}

// send writes one JSON-RPC request (the same bytes as Python's json.dumps) and records it for latency matching.
func (c *Collector) send(ctx context.Context, method string, params pyValue) (int64, error) {
	c.sendMu.Lock()
	if err := ctx.Err(); err != nil {
		c.sendMu.Unlock()
		return 0, err
	}
	conn := c.conn
	if conn == nil {
		c.sendMu.Unlock()
		return 0, errors.New("not connected")
	}
	id := c.nextID
	c.nextID++
	req := pyDictOf("id", pyIntOf(id), "method", pyString(method), "params", params)
	payload := append(pyDumps(req), '\n')
	c.tracker.RecordSend(id, monoNs())
	if c.cfg.HandshakeTimeout > 0 {
		_ = conn.SetWriteDeadline(time.Now().Add(c.cfg.HandshakeTimeout))
	}
	if err := ctx.Err(); err != nil {
		c.sendMu.Unlock()
		return 0, err
	}
	_, err := conn.Write(payload)
	c.sendMu.Unlock()
	if err == nil {
		c.sampleTCPRTT(conn)
	}
	return id, err
}

// reply writes one JSON-RPC response to a server-initiated request (such as mining.ping).
func (c *Collector) reply(id, result pyValue) error {
	c.sendMu.Lock()
	conn := c.conn
	if conn == nil {
		c.sendMu.Unlock()
		return errors.New("not connected")
	}
	resp := pyDictOf("id", id, "result", result, "error", pyValue{kind: pyNull})
	payload := append(pyDumps(resp), '\n')
	if c.cfg.HandshakeTimeout > 0 {
		_ = conn.SetWriteDeadline(time.Now().Add(c.cfg.HandshakeTimeout))
	}
	_, err := conn.Write(payload)
	c.sendMu.Unlock()
	return err
}

// isReplyableID reports whether v is a non-null JSON-RPC scalar id we should echo in a response.
func isReplyableID(v pyValue) bool {
	switch v.kind {
	case pyInt, pyStr:
		return true
	case pyFloat:
		return !math.IsNaN(v.f) && !math.IsInf(v.f, 0)
	}
	return false
}

// sampleTCPRTT: the kernel RTT through a SOCKS proxy only measures the local hop, so it's skipped there.
func (c *Collector) sampleTCPRTT(conn net.Conn) {
	if c.cfg.UseProxy || conn == nil {
		return
	}
	c.tracker.RecordTCPRTTUs(sampleTCPRTTUs(conn))
}

type pendingMsg struct {
	msg pyValue
	l   line
}

// call sends a request and waits (up to the handshake timeout) for the response with its id. Any other tracked
// responses are consumed (refreshing TCP RTT); everything else is queued for processing after the handshake, with
// its own receipt timestamp.
func (c *Collector) call(ctx context.Context, r *lineReader, method string, params pyValue, pending *[]pendingMsg) (pyValue, error) {
	id, err := c.send(ctx, method, params)
	if err != nil {
		return pyValue{}, err
	}
	deadline := time.Now().Add(c.cfg.HandshakeTimeout)
	for {
		l, err := r.next(deadline)
		if err != nil {
			if isTimeout(err) {
				return pyValue{}, &noResponseError{method, c.cfg.HandshakeTimeout}
			}
			c.rejectLineError(err)
			return pyValue{}, err
		}
		msg, ok := c.decode(l)
		if !ok {
			continue
		}
		if m, _ := msg.get("method"); !m.truthy() {
			if idv, ok := msg.get("id"); ok {
				if k, ok := pyIDKey(idv); ok && k == id {
					c.tracker.TryResolve(msg, l.mono)
					c.sampleTCPRTT(r.conn)
					return msg, nil
				}
			}
		}
		if c.tracker.TryResolve(msg, l.mono) {
			c.sampleTCPRTT(r.conn)
			continue
		}
		c.log.Info("queued server message while awaiting response", "method", method)
		*pending = append(*pending, pendingMsg{msg, l})
	}
}

// noResponseError: the pool didn't answer a handshake request in time.
type noResponseError struct {
	method  string
	timeout time.Duration
}

func (e *noResponseError) Error() string {
	return fmt.Sprintf("no response to %s within %s", e.method, e.timeout)
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// handshake is connect_to_stratum after the TCP connect: subscribe, authorize.
func (c *Collector) handshake(ctx context.Context, r *lineReader) ([]pendingMsg, error) {
	var pending []pendingMsg
	start := time.Now()
	if c.cfg.Configure != nil {
		if err := c.configure(ctx, r, &pending); err != nil {
			return nil, err
		}
	}
	sub, err := c.call(ctx, r, "mining.subscribe", c.subscribeParams(), &pending)
	if err != nil {
		return nil, fmt.Errorf("mining.subscribe: %w", err)
	}
	if e, ok := sub.get("error"); ok && e.truthy() {
		c.log.Warn("subscribe error from pool", "error", string(pyDumps(e)))
	}
	subscribed := false
	if res, ok := sub.get("result"); ok && res.kind != pyNull {
		if res.kind != pyList || len(res.items) < 2 {
			// Python: `extranonce1, extranonce2_length = result[-2:]` raises -> the attempt fails
			return nil, fmt.Errorf("mining.subscribe: unexpected result %s", pyDumps(res))
		}
		c.extranonce1, c.extranonce2 = res.items[len(res.items)-2], res.items[len(res.items)-1]
		subscribed = true
		c.log.Info("subscribed", "extranonce1", pyStrOf(c.extranonce1), "extranonce2_length", pyStrOf(c.extranonce2))
	} else {
		c.log.Warn("subscribe response missing result", "resp", string(pyDumps(sub)))
	}
	auth, err := c.call(ctx, r, "mining.authorize", c.authorizeParams(), &pending)
	if err != nil {
		return nil, fmt.Errorf("mining.authorize: %w", err)
	}
	if res, _ := auth.get("result"); res.kind == pyTrue {
		c.log.Info("authorized with the pool")
	} else {
		c.log.Warn("authorization rejected by pool", "resp", string(pyDumps(auth)))
	}
	c.metrics.SetSubscribed(subscribed)
	c.log.Info("handshake done", "took", time.Since(start).Round(time.Millisecond), "queued", len(pending))
	return pending, nil
}

// configure sends mining.configure and records it with the reply. A pool that doesn't answer (some ignore the
// method) is recorded as no reply and the handshake goes on; only a connection error fails the attempt.
func (c *Collector) configure(ctx context.Context, r *lineReader, pending *[]pendingMsg) error {
	sent := time.Now()
	params := eventValueCap(*c.cfg.Configure, detailCap)
	resp, err := c.call(ctx, r, "mining.configure", *c.cfg.Configure, pending)
	var nr *noResponseError
	if errors.As(err, &nr) {
		c.log.Warn("no response to mining.configure, continuing", "within", nr.timeout)
		c.event(configureEvent("collector", sent, sent, params, false, pyValue{}, pyValue{}))
		return nil
	}
	if err != nil {
		return fmt.Errorf("mining.configure: %w", err)
	}
	res, _ := resp.get("result")
	e, _ := resp.get("error")
	c.log.Info("mining.configure", "result", truncate(string(pyDumps(res)), 300), "error", truncate(string(pyDumps(e)), 300))
	c.event(configureEvent("collector", sent, time.Now(), params, true, res, e))
	return nil
}

// process is _process_notification (observe-only: used by relay mode and tests).
func (c *Collector) process(msg pyValue, l line) {
	c.processMsg(msg, l, false)
}

func (c *Collector) processMsg(msg pyValue, l line, direct bool) {
	m, _ := msg.get("method")
	if m.kind != pyStr {
		if m.truthy() {
			c.log.Info("server notification", "method", pyStrOf(m))
		}
		return
	}
	switch m.s {
	case "mining.notify":
		params, ok := notifyParams(msg)
		if !ok {
			c.metrics.NotifyMalformed.Add(1)
			c.log.Warn("malformed mining.notify, quarantined", "msg", truncate(string(pyDumps(msg)), 300))
			c.reject(Rejection{TsNs: l.ts, Stage: "notify", Reason: "params: need a list of at least 9, job_id first and prev_hash a string or list",
				Raw: l.b})
			return
		}
		c.recordTemplate(params, l.ts, l.app)
	case "mining.ping":
		if idv, ok := msg.get("id"); ok && isReplyableID(idv) {
			c.log.Debug("mining.ping", "id", pyStrOf(idv), "reply", direct)
			if direct {
				if err := c.reply(idv, pyString("pong")); err != nil {
					c.log.Debug("mining.ping pong send failed", "err", err)
				}
			}
		} else {
			c.log.Debug("mining.ping")
		}
	case "mining.set_difficulty":
		p, _ := msg.get("params")
		var v pyValue
		if p.kind == pyList && len(p.items) > 0 {
			v = p.items[0]
		}
		c.log.Info("mining.set_difficulty", "difficulty", pyStrOf(v))
	case "mining.set_extranonce":
		c.setExtranonce(msg, l)
	default:
		p, _ := msg.get("params")
		c.log.Info("server notification", "method", m.s, "params", truncate(string(pyDumps(p)), 300))
	}
}

// readDeadline returns the deadline for the next steady-state read: the earlier of ReadTimeout from now and
// (when NotifyTimeout > 0) NotifyTimeout from the last recorded template. expired is true if the notify deadline
// has already passed (so buffered non-notify traffic cannot keep the session alive past NotifyTimeout).
func (c *Collector) readDeadline(now time.Time) (deadline time.Time, notifyBound bool, expired bool) {
	deadline = now.Add(c.cfg.ReadTimeout)
	if c.cfg.NotifyTimeout <= 0 {
		return deadline, false, false
	}
	nd := c.lastNotify.Add(c.cfg.NotifyTimeout)
	if !now.Before(nd) {
		return time.Time{}, true, true
	}
	if !nd.After(deadline) {
		return nd, true, false
	}
	return deadline, false, false
}

func (c *Collector) notifyTimeoutErr(what string, now time.Time) error {
	d := now.Sub(c.lastNotify)
	if d >= time.Second {
		d = d.Round(time.Second)
	} else {
		d = d.Round(time.Millisecond)
	}
	return fmt.Errorf("no %s for %s", what, d)
}

// recordTemplate stores one template (a mining.notify, or an activated SV2 job in the same shape) received at tsNs.
func (c *Collector) recordTemplate(params [9]pyValue, tsNs, appNs int64) {
	d := newDocument(params, c.cfg.PoolName, c.extranonce1, c.extranonce2, tsNs, c.tracker.Estimate())
	d.AppTsNs = appNs
	d.Site, d.Replica = c.cfg.Site, c.cfg.Replica
	if params[pCoinbase1].kind != pyStr || d.Height == 0 {
		c.log.Warn("could not parse BIP34 height from coinbase1 (stored as 0)",
			"coinbase1", truncate(pyStrOf(params[pCoinbase1]), 80))
	}
	c.metrics.Notify(tsNs, appNs, d.Height)
	for _, e := range c.Bursts.Observe(tsNs, pyStrOf(params[pJobID]), pyStrOf(params[pPrevHash]), params[pCleanJobs].truthy()) {
		c.event(e)
	}
	c.log.Info("mining.notify", "job_id", truncate(pyStrOf(params[pJobID]), 64),
		"prev_hash", truncate(pyStrOf(params[pPrevHash]), 16), "clean", pyStrOf(params[pCleanJobs]),
		"height", d.Height, "app_minus_rx_us", (appNs-tsNs)/1000)
	c.lastNotify = time.Now()
	c.sessionTemplates++
	c.emit(d)
}

// decode parses a pool line with the pool limits, quarantining what can't be decoded.
func (c *Collector) decode(l line) (pyValue, bool) {
	msg, err := pyLoadsWith(l.b, poolLimits)
	if err != nil {
		reason := "invalid JSON"
		var le *pyLimitError
		if errors.As(err, &le) {
			reason = "JSON limit exceeded: " + le.Limit
		}
		c.log.Warn("undecodable line from pool, quarantined", "bytes", len(l.b), "reason", reason,
			"line", truncate(string(l.b), 200))
		c.reject(Rejection{TsNs: l.ts, Stage: "json", Reason: reason, Raw: l.b})
		return pyValue{}, false
	}
	return msg, true
}

// rejectLineError quarantines a line over the line cap (the connection is dropped by the caller).
func (c *Collector) rejectLineError(err error) {
	var tl *errLineTooLong
	if errors.As(err, &tl) {
		c.reject(Rejection{TsNs: time.Now().UnixNano(), Stage: "line", Reason: tl.Error(), Raw: tl.prefix})
	}
}

// sessionEvent is the ingest_events record of one pool connection (kind "session"): when the TCP connection was
// up, when the subscribe succeeded (zero if it never did), how many templates came in, and why it ended. With the
// "start" record (node), these are the facts behind "was this connection collecting at time t".
func (c *Collector) sessionEvent(ctx context.Context, connected, subscribed time.Time, err error, relay bool) IngestEvent {
	detail := map[string]any{"subscribed_at": nil, "end": "shutdown"}
	if !subscribed.IsZero() {
		detail["subscribed_at"] = subscribed.UTC().Format(time.RFC3339Nano)
	}
	if ctx.Err() == nil && err != nil {
		detail["end"] = truncate(err.Error(), 200)
	}
	if relay {
		detail["relay"] = true
	}
	return IngestEvent{Kind: "session", Start: connected, End: time.Now(), Templates: c.sessionTemplates, Detail: detail}
}

func (c *Collector) event(e IngestEvent) {
	if e.Kind == "burst" {
		c.metrics.Bursts.Add(1)
		c.log.Warn("burst of templates", "start", e.Start, "end", e.End, "templates", e.Templates, "peak_per_second", e.Peak,
			"continued", e.Detail["continued"] == true)
	}
	if c.Event != nil {
		c.Event(e)
	}
}

func (c *Collector) reject(r Rejection) {
	c.metrics.Rejected.Add(1)
	if c.Reject != nil {
		c.Reject(r)
	}
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n] + "..."
	}
	return s
}

// Run collects until ctx is done, reconnecting after every error (Python: get_stratum_work + main loop).
func (c *Collector) Run(ctx context.Context) {
	session := c.session
	if c.sv2Authority != nil {
		session = c.sv2Session // no latency probes or keep-alives: SV2 has no mining.subscribe
	}
	if c.cfg.StartDelay > 0 {
		c.log.Info("staggered start", "in", c.cfg.StartDelay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(c.cfg.StartDelay):
		}
	}
	for ctx.Err() == nil {
		err := session(ctx)
		c.metrics.SetSubscribed(false)
		if ctx.Err() != nil {
			return
		}
		c.metrics.Reconnects.Add(1)
		c.log.Error("connection error, reconnecting", "err", err, "in", c.cfg.RetryDelay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(c.cfg.RetryDelay):
		}
	}
}

func (c *Collector) session(ctx context.Context) (err error) {
	c.tracker.Reset()
	c.log.Info("connecting", "host", c.host, "port", c.port, "proxy", c.cfg.UseProxy)
	dialStart := time.Now()
	conn, err := c.dial(ctx)
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	connected, subscribed := time.Now(), time.Time{}
	if c.tcpInfoOn() { // snapshot now; the DNS lookup for its record runs beside the handshake
		info, at := tcpInfoFields(conn), time.Now()
		go func() {
			c.emitTCP(info, connected, at, "connect", c.connectFacts(ctx, conn, connected.Sub(dialStart)))
		}()
	}
	c.sessionTemplates = 0
	c.lastResub = nil
	defer func() { c.event(c.sessionEvent(ctx, connected, subscribed, err, false)) }()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	defer conn.Close()
	if c.tcpInfoOn() { // runs before the Close above: the socket's state as the connection ends
		defer func() {
			end := "shutdown"
			if ctx.Err() == nil && err != nil {
				end = truncate(err.Error(), 200)
			}
			c.tcpEvent(conn, connected, "end", map[string]any{"end": end})
		}()
	}
	r := newLineReader(conn)
	c.metrics.KernelTimestamps.Store(r.rx != nil)
	c.log.Info("connected", "kernel_rx_timestamps", r.rx != nil)
	c.setConn(conn)
	defer c.setConn(nil)

	pending, err := c.handshake(ctx, r)
	if err != nil {
		return err
	}
	subscribed = time.Now()
	c.lastNotify = subscribed

	sctx, stopSession := context.WithCancel(ctx)
	var bgWG sync.WaitGroup
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		c.sessionBackground(sctx, conn, connected)
	}()
	defer func() {
		stopSession()
		// Expire any blocked probe write without closing conn before the deferred "end" TCP_INFO snapshot runs.
		_ = conn.SetWriteDeadline(time.Now())
		bgWG.Wait()
	}()

	for _, p := range pending {
		c.processMsg(p.msg, p.l, true)
	}
	for {
		deadline, notifyBound, expired := c.readDeadline(time.Now())
		if expired {
			return c.notifyTimeoutErr("mining.notify", time.Now())
		}
		l, err := r.next(deadline)
		if err != nil {
			if notifyBound && isTimeout(err) {
				return c.notifyTimeoutErr("mining.notify", time.Now())
			}
			c.rejectLineError(err)
			return err
		}
		msg, ok := c.decode(l)
		if !ok {
			continue
		}
		if c.tracker.TryResolve(msg, l.mono) {
			// Sample TCP_INFO right after a probe/keep-alive response arrives: the kernel updates tcpi_rtt when
			// the ACK for our outbound request arrives, whereas sampling at write time still saw the previous RTT.
			c.sampleTCPRTT(conn)
			// Response to a latency probe or keep-alive: other extranonce values are recorded, not applied.
			// (Compared only here: during the handshake the values in force may still be the previous connection's.)
			c.checkResubscribe(msg, l)
			continue
		}
		c.processMsg(msg, l, true)
	}
}

// warmupEnabled reports whether this collector should run initial TCP_INFO.tcpi_rtt warmup probes after each
// connect/reconnect (direct Linux connections with probing and warmup explicitly configured).
func (c *Collector) warmupEnabled() bool {
	return tcpInfoSupported && !c.cfg.UseProxy && c.cfg.WarmupProbes > 0 &&
		c.cfg.WarmupInterval > 0 && c.cfg.WarmupInterval < c.cfg.ProbeInterval
}

// nextProbeDelay returns the delay before the next latency probe. Direct TCP connections with warmup enabled start
// each session with WarmupProbes probes spaced by WarmupInterval (when shorter than ProbeInterval) so Linux
// TCP_INFO.tcpi_rtt (1/8 EWMA, updated only on outbound segments) converges from any initial handshake RTT spike in
// seconds rather than ~15-20 minutes at the steady-state ProbeInterval.
func (c *Collector) nextProbeDelay(warmupLeft int) time.Duration {
	if warmupLeft > 0 && c.warmupEnabled() {
		return c.cfg.WarmupInterval
	}
	return c.cfg.ProbeInterval
}

// sessionBackground runs per-session periodic tasks after the handshake succeeds: latency probes (with optional
// cold-start TCP RTT warmup on direct connections), periodic TCP_INFO snapshots, and keep-alive re-subscribes. Both
// probes and keep-alives are plain mining.subscribe requests whose responses the read loop consumes by id.
func (c *Collector) sessionBackground(ctx context.Context, conn net.Conn, connected time.Time) {
	var probeTimer *time.Timer
	var probeC <-chan time.Time
	warmupLeft := 0
	if c.cfg.ProbeInterval > 0 {
		if c.warmupEnabled() {
			warmupLeft = c.cfg.WarmupProbes
		}
		probeTimer = time.NewTimer(c.nextProbeDelay(warmupLeft))
		defer probeTimer.Stop()
		probeC = probeTimer.C
	}

	var tcpTicker *time.Ticker
	var tcpC <-chan time.Time
	if c.tcpInfoOn() {
		tcpTicker = time.NewTicker(c.cfg.TCPInfoEvery)
		defer tcpTicker.Stop()
		tcpC = tcpTicker.C
	}

	var kaTicker *time.Ticker
	var kaC <-chan time.Time
	if c.cfg.KeepAlive && c.cfg.KeepAliveEvery > 0 {
		kaTicker = time.NewTicker(c.cfg.KeepAliveEvery)
		defer kaTicker.Stop()
		kaC = kaTicker.C
	}

	if probeC == nil && tcpC == nil && kaC == nil {
		return
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-probeC:
			if warmupLeft > 0 {
				warmupLeft--
			}
			if _, err := c.send(ctx, "mining.subscribe", c.subscribeParams()); err == nil {
				c.tracker.PrunePending(monoNs(), int64(2*c.cfg.ProbeInterval))
			} else if ctx.Err() == nil {
				c.log.Debug("latency probe send failed", "err", err)
			}
			if ctx.Err() != nil {
				return
			}
			probeTimer.Reset(c.nextProbeDelay(warmupLeft))
		case <-tcpC:
			c.tcpEvent(conn, connected, "sample", nil)
		case <-kaC:
			if _, err := c.send(ctx, "mining.subscribe", c.subscribeParams()); err == nil {
				c.log.Info("keep-alive subscribe sent")
			}
		}
	}
}

// ── miner-relay mode (--enable-stratum-client; Python run_proxy) ────────────────────────────────────────────────

const (
	relayKeepAliveIdle     = 30 * time.Second
	relayKeepAliveInterval = 15 * time.Second
	relayKeepAliveCount    = 4
)

func enableRelayKeepAlive(conn net.Conn) {
	tc, ok := conn.(*net.TCPConn)
	if !ok {
		return
	}
	if err := tc.SetKeepAliveConfig(net.KeepAliveConfig{
		Enable:   true,
		Idle:     relayKeepAliveIdle,
		Interval: relayKeepAliveInterval,
		Count:    relayKeepAliveCount,
	}); err != nil {
		_ = tc.SetKeepAlive(true)
		_ = tc.SetKeepAlivePeriod(relayKeepAliveIdle)
	}
}

func deadlineAfter(d time.Duration) time.Time {
	if d <= 0 {
		return time.Time{}
	}
	return time.Now().Add(d)
}

// RunRelay accepts one miner at a time on listenAddr and relays between it and the pool, collecting the pool's
// mining.notify like the direct mode. The miner does the handshake.
func (c *Collector) RunRelay(ctx context.Context, listenAddr string) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	context.AfterFunc(ctx, func() { ln.Close() })
	c.log.Info("listening for stratum client connections", "addr", ln.Addr().String())
	for {
		client, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			c.log.Error("accept failed", "err", err)
			time.Sleep(time.Second)
			continue
		}
		c.log.Info("accepted connection", "from", client.RemoteAddr().String())
		if err := c.relaySession(ctx, client); err != nil {
			c.log.Error("relay session ended", "err", err)
		}
		c.metrics.SetSubscribed(false)
	}
}

func (c *Collector) connectWithRetries(ctx context.Context) (net.Conn, error) {
	var err error
	for attempt := 1; attempt <= 5; attempt++ { // Python connect_to_stratum: max_retries = 5
		var conn net.Conn
		if conn, err = c.dial(ctx); err == nil {
			return conn, nil
		}
		c.metrics.Reconnects.Add(1)
		c.log.Error("failed to connect to stratum server", "attempt", attempt, "err", err)
		if attempt < 5 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(c.cfg.RetryDelay):
			}
		}
	}
	return nil, err
}

func (c *Collector) relaySession(ctx context.Context, client net.Conn) (err error) {
	defer client.Close()
	enableRelayKeepAlive(client)
	// A new Watcher per miner in Python: fresh tracker and extranonce.
	c.tracker.Reset()
	c.resetExtranonce()
	pool, err := c.connectWithRetries(ctx)
	if err != nil {
		return err
	}
	// The miner does the handshake, so there is no subscribe time of our own; runs after wg.Wait (no race on the
	// template count).
	connected := time.Now()
	c.sessionTemplates = 0
	rec := newRelayRecorder(c)
	defer func() {
		e := c.sessionEvent(ctx, connected, time.Time{}, err, true)
		e.Detail["end_cause"] = relayEndCause(ctx, err)
		for k, v := range rec.finish() { // pending requests become no_reply rows before the session row
			e.Detail[k] = v
		}
		c.event(e)
	}()
	defer pool.Close()
	c.setConn(pool)
	defer c.setConn(nil)
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	context.AfterFunc(sctx, func() { pool.Close(); client.Close() })

	toClient := make(chan []byte, 4096)
	var wg sync.WaitGroup
	wg.Add(2)
	errs := make(chan error, 3)
	go func() { // pool -> collector (+ queue for the miner); never blocks on the miner
		defer wg.Done()
		defer close(toClient)
		r := newLineReader(pool)
		c.metrics.KernelTimestamps.Store(r.rx != nil)
		for {
			l, err := r.next(deadlineAfter(c.cfg.ReadTimeout))
			if err != nil {
				c.rejectLineError(err)
				errs <- &relayErr{"pool", fmt.Errorf("pool: %w", err)}
				cancel()
				return
			}
			if msg, ok := c.decode(l); ok && msg.truthy() {
				c.process(msg, l)
				rec.fromPool(msg, l)
				if res, ok := msg.get("result"); ok && res.kind == pyList && len(res.items) >= 2 {
					c.extranonce1, c.extranonce2 = res.items[len(res.items)-2], res.items[len(res.items)-1]
					c.metrics.SetSubscribed(true)
				}
			}
			select {
			case toClient <- append(l.b, '\n'):
			default:
				errs <- &relayErr{"miner", errors.New("miner is not reading (relay queue full)")}
				cancel()
				return
			}
		}
	}()
	go func() { // queue -> miner
		defer wg.Done()
		for b := range toClient {
			_ = client.SetWriteDeadline(deadlineAfter(c.cfg.HandshakeTimeout))
			if _, err := client.Write(b); err != nil {
				errs <- &relayErr{"miner", fmt.Errorf("sending to client: %w", err)}
				cancel()
				for range toClient { // drain so the pool reader never blocks
				}
				return
			}
		}
	}()
	// miner -> pool
	cr := newLineReader(client)
	for {
		l, err := cr.next(deadlineAfter(c.cfg.RelayMinerTimeout))
		if err != nil {
			errs <- &relayErr{"miner", fmt.Errorf("client: %w", err)}
			break
		}
		rec.fromMiner(l)
		c.sendMu.Lock()
		_ = pool.SetWriteDeadline(deadlineAfter(c.cfg.HandshakeTimeout))
		_, werr := pool.Write(append(l.b, '\n'))
		c.sendMu.Unlock()
		if werr != nil {
			errs <- &relayErr{"pool", fmt.Errorf("sending to pool: %w", werr)}
			break
		}
		c.sampleTCPRTT(pool)
	}
	cancel()
	wg.Wait()
	return <-errs
}
