// stratum-work collector, Go port of collector/main.py (stratum-work#148). One process per pool: connects to one
// Stratum endpoint, records every mining.notify with its receipt time, and writes it to Postgres and RabbitMQ.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	maxWarmupProbes       = 60
	minWarmupIntervalSecs = 0.5
)

var version = "dev" // set with -ldflags "-X main.version=..."

type Config struct {
	URL, UserPass, PoolName                                         string
	RabbitHost, RabbitUser, RabbitExchange                          string
	RabbitPort                                                      int
	RabbitPassword                                                  string // env RABBITMQ_PASSWORD only
	PGHost, PGPort, PGDatabase, PGUser, PGSSLMode, PGPassword       string // PGPassword: env PG_PASSWORD only
	PGMaxQueue                                                      int
	Site, Replica                                                   string
	Node                                                            string
	KeepAlive                                                       bool
	LogLevel                                                        string
	UseProxy                                                        bool
	ProxyHost                                                       string
	ProxyPort                                                       int
	EnableStratumClient                                             bool
	StratumClientPort                                               int
	UserAgent                                                       *string
	SourceKind                                                      string   // sources.kind label; "" = none
	Configure                                                       *pyValue // mining.configure params sent on connect; nil = none
	ProbeInterval                                                   float64
	WarmupProbes                                                    int
	WarmupInterval                                                  float64
	TCPInfoInterval                                                 float64
	HandshakeTimeout, ReadTimeout, NotifyTimeout, RelayMinerTimeout float64
	ReplicaStagger                                                  float64
	BurstThreshold                                                  int     // templates per second that make a burst second; 0 = off
	BurstGap                                                        float64 // seconds without a burst second that end an episode
	HTTPPort                                                        int
	ReadyMaxNotifyAgeMin                                            float64

	Warnings []string // accepted-but-ignored flags etc., logged once the logger exists
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func envFloat(k string, def float64) float64 {
	if v := os.Getenv(k); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil {
			return f
		}
	}
	return def
}

// parseConfig accepts the Python collector's flags (long and short forms) with the same defaults and env vars.
// Differences: passwords come only from the environment (RABBITMQ_PASSWORD, PG_PASSWORD) and passing one on the
// command line is an error; the chain-classification flags (ignoredTipFlags) are accepted and ignored. The MongoDB
// flags (--db-url, --db-name, --db-username, --db-password and their short forms) are not accepted.
func parseConfig(args []string, stderr io.Writer) (*Config, error) {
	c := &Config{}
	fs := flag.NewFlagSet("collector", flag.ContinueOnError)
	fs.SetOutput(stderr)
	str := func(p *string, names []string, def, usage string) {
		for _, n := range names {
			fs.StringVar(p, n, def, usage)
		}
	}
	integer := func(p *int, names []string, def int, usage string) {
		for _, n := range names {
			fs.IntVar(p, n, def, usage)
		}
	}
	boolean := func(p *bool, names []string, usage string) {
		for _, n := range names {
			fs.BoolVar(p, n, false, usage)
		}
	}
	str(&c.URL, []string{"u", "url"}, "", "stratum server URL, e.g. stratum+tcp://pool.example:3333, or stratum2+tcp://pool.example:3336/<authority key> for Stratum V2 (required)")
	str(&c.UserPass, []string{"up", "userpass"}, "", "user:password for mining.authorize (required)")
	str(&c.PoolName, []string{"p", "pool-name"}, "", "pool name (default: hostname from --url)")
	str(&c.RabbitHost, []string{"r", "rabbitmq-host"}, envOr("RABBITMQ_HOST", "localhost"), "RabbitMQ host (env RABBITMQ_HOST)")
	integer(&c.RabbitPort, []string{"rpc", "rabbitmq-port"}, envInt("RABBITMQ_PORT", 5672), "RabbitMQ port (env RABBITMQ_PORT)")
	str(&c.RabbitUser, []string{"ru", "rabbitmq-username"}, os.Getenv("RABBITMQ_USERNAME"), "RabbitMQ username (env RABBITMQ_USERNAME; publishing is enabled when this and env RABBITMQ_PASSWORD are set)")
	var rabbitPassFlag, pgPassFlag, rpcPassFlag string
	str(&rabbitPassFlag, []string{"rp", "rabbitmq-password"}, "", "not accepted: set env RABBITMQ_PASSWORD")
	str(&c.RabbitExchange, []string{"re", "rabbitmq-exchange"}, envOr("RABBITMQ_EXCHANGE", "mining_notify_exchange"), "RabbitMQ fanout exchange (env RABBITMQ_EXCHANGE)")
	str(&c.PGHost, []string{"pg-host"}, os.Getenv("PG_HOST"), "Postgres host (env PG_HOST); the sink is enabled when --pg-host and --pg-user are set")
	str(&c.PGPort, []string{"pg-port"}, envOr("PG_PORT", "5432"), "Postgres port (env PG_PORT)")
	str(&c.PGDatabase, []string{"pg-database"}, envOr("PG_DATABASE", "stratum"), "Postgres database (env PG_DATABASE)")
	str(&c.PGUser, []string{"pg-user"}, os.Getenv("PG_USER"), "Postgres user (env PG_USER)")
	str(&pgPassFlag, []string{"pg-password"}, "", "not accepted: set env PG_PASSWORD")
	str(&c.PGSSLMode, []string{"pg-sslmode"}, envOr("PG_SSLMODE", "prefer"), "libpq sslmode (env PG_SSLMODE)")
	// 10,000 templates (~27 MiB full) instead of Python's 50,000 (~133 MiB): at ~4,400 templates/day per pool that
	// still buffers more than 2 days of Postgres outage, and keeps a pod inside a 64 Mi limit on small nodes.
	integer(&c.PGMaxQueue, []string{"pg-max-queue"}, envInt("PG_MAX_QUEUE", 10_000),
		"templates buffered while Postgres is unreachable; the oldest are dropped beyond this (env PG_MAX_QUEUE)")
	str(&c.Site, []string{"collector-site"}, envOr("COLLECTOR_SITE", "local"), "where this collector runs, stored with the source (env COLLECTOR_SITE)")
	str(&c.Replica, []string{"collector-replica"}, envOr("COLLECTOR_REPLICA", "a"), "replica identity when a pool is collected more than once per site, stored with the source (env COLLECTOR_REPLICA)")
	str(&c.Node, []string{"collector-node"}, os.Getenv("COLLECTOR_NODE"), "the machine (e.g. Kubernetes node) this process runs on, whose clock stamps received_at; recorded in its ingest_events \"start\" row (env COLLECTOR_NODE)")
	boolean(&c.KeepAlive, []string{"k", "keep-alive"}, "send mining.subscribe every 480 s to keep the connection alive")
	str(&c.LogLevel, []string{"l", "log-level"}, "INFO", "DEBUG, INFO, WARNING, ERROR or CRITICAL")
	boolean(&c.UseProxy, []string{"use-proxy"}, "connect through a SOCKS5 proxy")
	str(&c.ProxyHost, []string{"proxy-host"}, "localhost", "SOCKS5 proxy host")
	integer(&c.ProxyPort, []string{"proxy-port"}, 9050, "SOCKS5 proxy port")
	boolean(&c.EnableStratumClient, []string{"enable-stratum-client"}, "relay between a mining device and the pool")
	integer(&c.StratumClientPort, []string{"stratum-client-port"}, 3333, "port for the mining device to connect to")
	var userAgent string
	str(&userAgent, []string{"stratum-user-agent"}, "", "client identifier sent with mining.subscribe (default: omitted)")
	str(&c.SourceKind, []string{"source-kind"}, os.Getenv("COLLECTOR_SOURCE_KIND"),
		"label stored as this collector's sources.kind (e.g. relay), so sources of one pool and site that collect differently can be told apart; needs a --collector-replica of its own next to unlabelled collectors of the pool; default: none (env COLLECTOR_SOURCE_KIND)")
	var configure string
	str(&configure, []string{"stratum-configure"}, "",
		`mining.configure params (a JSON list) to send before mining.subscribe on every connection, e.g. '[["version-rolling"], {"version-rolling.mask": "1fffe000", "version-rolling.min-bit-count": 2}]'; not with --enable-stratum-client (the miner sends its own); default: not sent`)
	// Chain classification moved to read time (docs/design/one-templates-table.md), so the collector no longer
	// follows a node tip. Its flags stay accepted for one release: an unknown flag makes the parser exit, which would
	// crash-loop a deployment that still passes one. String-typed, so no old value can fail to parse.
	ignored := make([]string, len(ignoredTipFlags))
	for i, n := range ignoredTipFlags {
		fs.StringVar(&ignored[i], n, "", "ignored: chain classification moved to read time")
	}
	str(&rpcPassFlag, []string{"bitcoin-rpc-password"}, "", "not accepted (and no longer used)")
	fs.Float64Var(&c.ProbeInterval, "latency-probe-interval", 60.0, "seconds between latency probes (0 disables)")
	fs.IntVar(&c.WarmupProbes, "latency-warmup-probes", envInt("COLLECTOR_LATENCY_WARMUP_PROBES", 0),
		"optional initial direct-TCP latency probes after connect/reconnect so kernel TCP_INFO.tcpi_rtt converges quickly (0-60; 0 = off; env COLLECTOR_LATENCY_WARMUP_PROBES)")
	fs.Float64Var(&c.WarmupInterval, "latency-warmup-interval", envFloat("COLLECTOR_LATENCY_WARMUP_INTERVAL", 2.0),
		"seconds between initial latency warmup probes when --latency-warmup-probes > 0 (>= 0.5, capped by --latency-probe-interval; env COLLECTOR_LATENCY_WARMUP_INTERVAL)")
	fs.Float64Var(&c.TCPInfoInterval, "tcp-info-interval", envFloat("COLLECTOR_TCP_INFO_INTERVAL", 0),
		"seconds between snapshots of the pool connection's kernel TCP state, recorded in ingest_events (kind tcp) with one at connect and one at the end; direct connections only; 0 = off (env COLLECTOR_TCP_INFO_INTERVAL)")
	integer(&c.BurstThreshold, []string{"burst-threshold"}, envInt("COLLECTOR_BURST_THRESHOLD", defaultBurstConfig.Threshold),
		"templates in one second that make it a burst second, recorded in ingest_events; templates are stored regardless; 0 = off (env COLLECTOR_BURST_THRESHOLD)")
	fs.Float64Var(&c.BurstGap, "burst-gap", envFloat("COLLECTOR_BURST_GAP", defaultBurstConfig.Gap.Seconds()),
		"seconds without a burst second that end a burst episode (env COLLECTOR_BURST_GAP)")
	fs.Float64Var(&c.HandshakeTimeout, "handshake-timeout", envFloat("COLLECTOR_HANDSHAKE_TIMEOUT", 30), "seconds for the TCP/proxy connect and each subscribe/authorize round trip (env COLLECTOR_HANDSHAKE_TIMEOUT)")
	fs.Float64Var(&c.ReadTimeout, "read-timeout", envFloat("COLLECTOR_READ_TIMEOUT", 600), "seconds without data before reconnecting (env COLLECTOR_READ_TIMEOUT)")
	fs.Float64Var(&c.NotifyTimeout, "notify-timeout", envFloat("COLLECTOR_NOTIFY_TIMEOUT", 600), "seconds without a mining.notify (or SV2 template) before reconnecting, even when other messages arrive; 0 disables (env COLLECTOR_NOTIFY_TIMEOUT)")
	fs.Float64Var(&c.RelayMinerTimeout, "relay-miner-timeout", envFloat("COLLECTOR_RELAY_MINER_TIMEOUT", 600), "seconds without data from the miner in relay mode before ending the session; 0 disables (env COLLECTOR_RELAY_MINER_TIMEOUT)")
	fs.Float64Var(&c.ReplicaStagger, "replica-stagger", envFloat("COLLECTOR_REPLICA_STAGGER", 0), "seconds per replica index to delay the first connection (a or 0: none, b or 1: 1x, ...), so replicas of a pool stay out of phase; 0 = off (env COLLECTOR_REPLICA_STAGGER)")
	fs.IntVar(&c.HTTPPort, "http-port", envInt("COLLECTOR_HTTP_PORT", 0), "port for /livez, /readyz and /metrics; 0 disables (env COLLECTOR_HTTP_PORT)")
	fs.Float64Var(&c.ReadyMaxNotifyAgeMin, "ready-max-notify-age", envFloat("COLLECTOR_READY_MAX_NOTIFY_AGE", 10), "/readyz fails when the last mining.notify is older than this many minutes (env COLLECTOR_READY_MAX_NOTIFY_AGE)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if fs.NArg() > 0 {
		return nil, fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	for _, p := range []struct {
		names []string
		env   string
	}{{[]string{"rp", "rabbitmq-password"}, "RABBITMQ_PASSWORD"}, {[]string{"pg-password"}, "PG_PASSWORD"}} {
		for _, n := range p.names {
			if set[n] {
				return nil, fmt.Errorf("--%s is not accepted on the command line (it would be visible in the process list); set the %s environment variable instead", p.names[len(p.names)-1], p.env)
			}
		}
	}
	// Was refused before as well (a password in the process list), so nothing passes it; keep refusing it.
	if set["bitcoin-rpc-password"] {
		return nil, errors.New("--bitcoin-rpc-password is not accepted on the command line (it would be visible in the process list); the collector no longer uses it")
	}
	for _, n := range ignoredTipFlags {
		if set[n] {
			c.Warnings = append(c.Warnings, fmt.Sprintf("flag --%s is ignored: chain classification moved to read time (docs/design/one-templates-table.md)", n))
		}
	}
	if c.URL == "" || c.UserPass == "" {
		return nil, errors.New("--url and --userpass are required")
	}
	if isSV2URL(c.URL) {
		if _, _, _, err := parseSV2URL(c.URL); err != nil {
			return nil, err
		}
		if c.EnableStratumClient {
			return nil, errors.New("--enable-stratum-client works with stratum+tcp URLs only")
		}
	} else if _, _, err := parseStratumURL(c.URL); err != nil {
		return nil, err
	}
	if set["stratum-user-agent"] {
		c.UserAgent = &userAgent
	}
	if len(c.SourceKind) > 64 {
		return nil, errors.New("--source-kind: at most 64 characters")
	}
	if set["stratum-configure"] {
		if isSV2URL(c.URL) {
			return nil, errors.New("--stratum-configure is a Stratum V1 option")
		}
		if c.EnableStratumClient {
			return nil, errors.New("--stratum-configure can't be used with --enable-stratum-client: the miner does the handshake")
		}
		v, err := pyLoads([]byte(configure))
		if err != nil || v.kind != pyList {
			return nil, errors.New("--stratum-configure: must be a JSON list (mining.configure's params)")
		}
		c.Configure = &v
	}
	if c.PoolName == "" {
		u, _ := url.Parse(c.URL)
		c.PoolName = strings.ToLower(u.Hostname()) // Python urlparse().hostname is lower-cased
	}
	switch c.LogLevel {
	case "DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL":
	default:
		return nil, fmt.Errorf("invalid --log-level %q (DEBUG, INFO, WARNING, ERROR, CRITICAL)", c.LogLevel)
	}
	if c.Replica == "" {
		return nil, errors.New("--collector-replica must not be empty")
	}
	if c.WarmupProbes < 0 || c.WarmupProbes > maxWarmupProbes {
		return nil, fmt.Errorf("--latency-warmup-probes must be between 0 and %d", maxWarmupProbes)
	}
	if c.WarmupInterval < 0 || math.IsNaN(c.WarmupInterval) || math.IsInf(c.WarmupInterval, 0) {
		return nil, errors.New("--latency-warmup-interval must be >= 0")
	}
	if c.WarmupProbes > 0 && c.WarmupInterval < minWarmupIntervalSecs {
		return nil, fmt.Errorf("--latency-warmup-interval must be >= %.1f when --latency-warmup-probes > 0", minWarmupIntervalSecs)
	}
	c.RabbitPassword = os.Getenv("RABBITMQ_PASSWORD")
	c.PGPassword = os.Getenv("PG_PASSWORD")
	return c, nil
}

// ignoredTipFlags were the node-tip and chain-classification settings (stratum-work#148 ported them from the
// Python collector). Accepted and ignored for one release; remove them after that.
var ignoredTipFlags = []string{"bitcoin-zmq-block", "bitcoin-rpc-user", "bitcoin-rpc-host", "bitcoin-rpc-port",
	"bitcoin-rpc-scheme", "bitcoin-rpc-ca-file", "bitcoin-rpc-timeout", "btc-chain-divergence-threshold",
	"btc-tip-stale-seconds", "bch-confirmation-url", "bch-confirmation-timeout"}

// logStartupWarnings logs the accepted-but-ignored flags once, when the logger exists.
func logStartupWarnings(log *slog.Logger, cfg *Config) {
	for _, w := range cfg.Warnings {
		log.Warn(w)
	}
}

func secs(f float64) time.Duration { return time.Duration(f * float64(time.Second)) }

func main() {
	cfg, err := parseConfig(os.Args[1:], os.Stderr)
	if err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(os.Stderr, "error:", err)
		}
		os.Exit(2)
	}
	os.Exit(run(cfg))
}

func run(cfg *Config) int {
	lvl := map[string]slog.Level{"DEBUG": slog.LevelDebug, "INFO": slog.LevelInfo, "WARNING": slog.LevelWarn,
		"ERROR": slog.LevelError, "CRITICAL": slog.LevelError + 4}[cfg.LogLevel]
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: lvl})).With("pool", cfg.PoolName)
	logStartupWarnings(log, cfg)
	log.Info("starting", "version", version, "site", cfg.Site, "replica", cfg.Replica, "kind", cfg.SourceKind, "node", cfg.Node)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	metrics := &Metrics{}

	var pg *PostgresSink
	if cfg.PGHost != "" && cfg.PGUser != "" {
		pg = NewPostgresSink(PGConfig{Host: cfg.PGHost, Port: cfg.PGPort, Database: cfg.PGDatabase, User: cfg.PGUser,
			Password: cfg.PGPassword, SSLMode: cfg.PGSSLMode, Site: cfg.Site, Replica: cfg.Replica,
			Kind: cfg.SourceKind, ConnectTimeout: 10 * time.Second}, cfg.PoolName, cfg.URL, log)
		if cfg.PGMaxQueue > 0 {
			pg.maxQueue = cfg.PGMaxQueue
		}
		pg.Start()
	}
	if pg != nil {
		// Which machine's clock stamps this process's templates: a pod can land on a different node after every
		// restart, and the replica name doesn't say which.
		pg.SubmitEvent(startEvent(cfg.Node, version, time.Now()))
	}
	var rmq *RabbitMQPublisher
	if cfg.RabbitUser != "" && cfg.RabbitPassword != "" {
		rmq = NewRabbitMQPublisher(RabbitMQConfig{Host: cfg.RabbitHost, Port: cfg.RabbitPort, Username: cfg.RabbitUser,
			Password: cfg.RabbitPassword, Exchange: cfg.RabbitExchange, Heartbeat: 30 * time.Second,
			BlockedConnectionTimeout: 30 * time.Second, SocketTimeout: 10 * time.Second}, log).Start()
	} else if cfg.RabbitUser != "" {
		log.Warn("RabbitMQ disabled: --rabbitmq-username is set but RABBITMQ_PASSWORD is not")
	}
	var backends []string
	if rmq != nil {
		backends = append(backends, "RabbitMQ")
	}
	if pg != nil {
		backends = append(backends, fmt.Sprintf("Postgres (%s:%s/%s, site %s, replica %s)", cfg.PGHost, cfg.PGPort,
			cfg.PGDatabase, cfg.Site, cfg.Replica))
	}
	if len(backends) > 0 {
		log.Info("enabled backends: " + strings.Join(backends, ", "))
	} else {
		log.Info("running in connect-only mode (no RabbitMQ or Postgres backend enabled)")
	}

	toSinks := func(d *Document) {
		if pg != nil {
			pg.Submit(d)
		}
		if rmq != nil {
			rmq.Submit(d)
		}
	}
	collector, err := NewCollector(StratumConfig{
		URL: cfg.URL, UserPass: cfg.UserPass, UserAgent: cfg.UserAgent, PoolName: cfg.PoolName,
		Site: cfg.Site, Replica: cfg.Replica,
		UseProxy: cfg.UseProxy, ProxyHost: cfg.ProxyHost, ProxyPort: cfg.ProxyPort,
		HandshakeTimeout: secs(cfg.HandshakeTimeout), ReadTimeout: secs(cfg.ReadTimeout), NotifyTimeout: secs(cfg.NotifyTimeout),
		RelayMinerTimeout: secs(cfg.RelayMinerTimeout), RetryDelay: 5 * time.Second,
		StartDelay:     replicaStartDelay(cfg.Replica, secs(cfg.ReplicaStagger)),
		ProbeInterval:  secs(cfg.ProbeInterval),
		WarmupProbes:   cfg.WarmupProbes,
		WarmupInterval: secs(cfg.WarmupInterval),
		KeepAlive:      cfg.KeepAlive, KeepAliveEvery: 480 * time.Second,
		Configure: cfg.Configure, TCPInfoEvery: secs(cfg.TCPInfoInterval),
	}, log, metrics, toSinks)
	if err != nil {
		log.Error("invalid configuration", "err", err)
		return 2
	}
	if pg != nil {
		collector.Reject = pg.SubmitReject // quarantine: templates_rejected (#105)
		collector.Event = pg.SubmitEvent   // ingest_events: bursts (#105)
	}
	if cfg.BurstThreshold > 0 {
		collector.Bursts = NewBurstDetector(BurstConfig{Threshold: cfg.BurstThreshold, Gap: secs(cfg.BurstGap),
			MaxSegment: defaultBurstConfig.MaxSegment})
		go func() { // close episodes when the pool goes quiet (no template would trigger it)
			t := time.NewTicker(time.Second)
			defer t.Stop()
			for range t.C {
				for _, e := range collector.Bursts.Flush(time.Now()) {
					collector.event(e)
				}
			}
		}()
	}

	if cfg.HTTPPort > 0 {
		hs := &HealthServer{Metrics: metrics, MaxAge: secs(cfg.ReadyMaxNotifyAgeMin * 60), PG: pg, RMQ: rmq,
			Tracker: collector.tracker, log: log,
			Labels: map[string]string{"pool": cfg.PoolName, "site": cfg.Site, "replica": cfg.Replica, "version": version}}
		if err := hs.Serve(ctx, fmt.Sprintf(":%d", cfg.HTTPPort)); err != nil {
			log.Error("health server failed to start", "err", err)
			return 1
		}
	}

	code := 0
	if cfg.EnableStratumClient {
		if err := collector.RunRelay(ctx, fmt.Sprintf(":%d", cfg.StratumClientPort)); err != nil {
			log.Error("relay mode failed", "err", err)
			code = 1
		}
	} else {
		collector.Run(ctx)
	}
	log.Info("shutting down: flushing sinks")
	if pg != nil {
		pg.Close(5 * time.Second)
	}
	if rmq != nil {
		rmq.Close(5 * time.Second)
	}
	return code
}

// startEvent is the ingest_events record of a collector process starting (kind "start"). A template's node is the
// node of the latest start of its source at or before its received_at.
func startEvent(node, version string, at time.Time) IngestEvent {
	d := map[string]any{"node": nil, "version": version}
	if node != "" {
		d["node"] = node
	}
	return IngestEvent{Kind: "start", Start: at, End: at, Detail: d}
}

// replicaStartDelay staggers replicas of a pool by their index: replica "a" (or "0", a StatefulSet ordinal) starts
// at once, "b" ("1") after one stagger, "c" ("2") after two. Some pools drop idle connections on a fixed timer after
// they connect, so replicas started together are dropped together; a fixed offset keeps their gaps apart (a random
// jitter wouldn't: it overlaps often and drifts). A name of lowercase letters ending in one digit ("h0", "h1": a
// prefix before the StatefulSet ordinal, for a second set of replicas at the same site) is staggered by that digit.
// Other replica names start at once.
func replicaStartDelay(replica string, stagger time.Duration) time.Duration {
	if stagger <= 0 || replica == "" {
		return 0
	}
	if len(replica) > 1 {
		last := replica[len(replica)-1]
		if last < '0' || last > '9' {
			return 0
		}
		for _, r := range replica[:len(replica)-1] {
			if r < 'a' || r > 'z' {
				return 0
			}
		}
		return time.Duration(last-'0') * stagger
	}
	switch r := replica[0]; {
	case r >= 'a' && r <= 'z':
		return time.Duration(r-'a') * stagger
	case r >= '0' && r <= '9':
		return time.Duration(r-'0') * stagger
	}
	return 0
}
