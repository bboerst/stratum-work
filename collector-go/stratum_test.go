package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Fake Stratum server tests for the client (Python Watcher behavior plus #146 timeouts).

var testCB1 = "01000000" + "01" + strings.Repeat("00", 32) + "ffffffff" + "4b0393e20e" + strings.Repeat("00", 8)

func notifyLine(job string) string {
	return `{"id": null, "method": "mining.notify", "params": ["` + job + `", "` + strings.Repeat("11", 32) + `", "` +
		testCB1 + `", "ffffffff", [], "20000000", "1702e5b4", "69d72a43", true]}` + "\n"
}

type fakeConn struct {
	net.Conn
	r *bufio.Reader
}

// readReq reads one request and returns it decoded (fails the test on timeout).
func (f *fakeConn) readReq(t *testing.T) (pyValue, string) {
	t.Helper()
	_ = f.SetReadDeadline(time.Now().Add(5 * time.Second))
	l, err := f.r.ReadString('\n')
	if err != nil {
		t.Fatalf("fake pool: reading request: %v", err)
	}
	v, err := pyLoads([]byte(l))
	if err != nil {
		t.Fatalf("bad request %q", l)
	}
	return v, l
}

func (f *fakeConn) send(t *testing.T, s string) {
	t.Helper()
	if _, err := io.WriteString(f, s); err != nil {
		t.Fatalf("fake pool: write: %v", err)
	}
}

func reqID(v pyValue) string { id, _ := v.get("id"); return id.s }

func subResult(id string) string {
	return `{"id": ` + id + `, "result": [[["mining.notify", "x"]], "abcd1234", 8], "error": null}` + "\n"
}

func authResult(id string) string { return `{"id": ` + id + `, "result": true, "error": null}` + "\n" }

type fakePool struct {
	ln    net.Listener
	conns chan *fakeConn
	n     int
	mu    sync.Mutex
}

func newFakePool(t *testing.T) *fakePool {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &fakePool{ln: ln, conns: make(chan *fakeConn, 16)}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.mu.Lock()
			p.n++
			p.mu.Unlock()
			p.conns <- &fakeConn{c, bufio.NewReader(c)}
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return p
}

func (p *fakePool) count() int { p.mu.Lock(); defer p.mu.Unlock(); return p.n }

func (p *fakePool) accept(t *testing.T) *fakeConn {
	t.Helper()
	select {
	case c := <-p.conns:
		t.Cleanup(func() { c.Close() })
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("collector did not connect")
	}
	return nil
}

// handshake answers subscribe and authorize.
func (f *fakeConn) handshake(t *testing.T) {
	t.Helper()
	sub, _ := f.readReq(t)
	f.send(t, subResult(reqID(sub)))
	auth, _ := f.readReq(t)
	f.send(t, authResult(reqID(auth)))
}

func testCollector(t *testing.T, url string, mod func(*StratumConfig)) (*Collector, chan *Document, *Metrics, context.CancelFunc) {
	cfg := StratumConfig{URL: url, UserPass: "user.1:x", PoolName: "Fake", HandshakeTimeout: 2 * time.Second,
		ReadTimeout: 5 * time.Second, RetryDelay: 100 * time.Millisecond}
	if mod != nil {
		mod(&cfg)
	}
	docs := make(chan *Document, 100)
	m := &Metrics{}
	c, err := NewCollector(cfg, quietLog, m, func(d *Document) { docs <- d })
	if err != nil {
		t.Fatal(err)
	}
	return c, docs, m, func() {}
}

func nextDoc(t *testing.T, docs chan *Document) *Document {
	t.Helper()
	select {
	case d := <-docs:
		return d
	case <-time.After(5 * time.Second):
		t.Fatal("no document")
	}
	return nil
}

func poolURL(p *fakePool) string { return "stratum+tcp://" + p.ln.Addr().String() }

func TestHandshakeAndNotificationsInterleavedWithResponses(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	defer cancel()
	go c.Run(ctx)
	f := pool.accept(t)
	sub, raw := f.readReq(t)
	if raw != `{"id": 1, "method": "mining.subscribe", "params": []}`+"\n" {
		t.Errorf("subscribe bytes %q", raw)
	}
	f.send(t, notifyLine("early1")) // before the subscribe response
	f.send(t, subResult(reqID(sub)))
	auth, raw := f.readReq(t)
	if raw != `{"id": 2, "method": "mining.authorize", "params": ["user.1", "x"]}`+"\n" {
		t.Errorf("authorize bytes %q", raw)
	}
	f.send(t, `{"id": null, "method": "mining.set_difficulty", "params": [1024]}`+"\n"+notifyLine("early2"))
	f.send(t, authResult(reqID(auth)))
	f.send(t, notifyLine("live"))
	for _, want := range []string{"early1", "early2", "live"} {
		d := nextDoc(t, docs)
		if d.Params[pJobID].s != want || d.Extranonce1.s != "abcd1234" || d.Extranonce2Len.s != "8" || d.Height != 975507 {
			t.Errorf("got %s en1=%s", d.Params[pJobID].s, pyDumps(d.Extranonce1))
		}
	}
	if !m.Subscribed.Load() || m.Templates.Load() != 3 {
		t.Error("metrics", m.Subscribed.Load(), m.Templates.Load())
	}
}

func TestPartialLinesAndLinesSharingARead(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	defer cancel()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	a, b, cc := notifyLine("A"), notifyLine("B"), notifyLine("C")
	f.send(t, a[:40])
	time.Sleep(60 * time.Millisecond)
	f.send(t, a[40:]+b+cc[:50]) // completes A and B in one segment, starts C
	time.Sleep(60 * time.Millisecond)
	f.send(t, cc[50:])
	da, db, dc := nextDoc(t, docs), nextDoc(t, docs), nextDoc(t, docs)
	if da.Params[0].s != "A" || db.Params[0].s != "B" || dc.Params[0].s != "C" {
		t.Fatal("order")
	}
	if da.TsNs != db.TsNs {
		t.Errorf("A and B were completed by the same read but have different timestamps: %d %d", da.TsNs, db.TsNs)
	}
	if gap := time.Duration(dc.TsNs - db.TsNs); gap < 40*time.Millisecond {
		t.Errorf("C completed ~60 ms later, gap %v", gap)
	}
	if !m.KernelTimestamps.Load() {
		t.Log("kernel receive timestamps unavailable here; the clock fallback was used")
	}
	for _, d := range []*Document{da, db, dc} {
		if lag := time.Duration(d.AppTsNs - d.TsNs); lag < 0 || lag > 50*time.Millisecond {
			t.Errorf("receipt time vs post-read clock: %v", lag)
		}
	}
}

func TestReconnectsAfterThePoolClosesTheConnection(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	f.send(t, notifyLine("first"))
	nextDoc(t, docs)
	f.Close()
	f2 := pool.accept(t)
	sub, raw := f2.readReq(t)
	if !strings.Contains(raw, `"id": 3`) { // ids keep counting across reconnects, like Python
		t.Errorf("subscribe after reconnect: %q", raw)
	}
	f2.send(t, subResult(reqID(sub)))
	auth, _ := f2.readReq(t)
	f2.send(t, authResult(reqID(auth)))
	f2.send(t, notifyLine("second"))
	if d := nextDoc(t, docs); d.Params[0].s != "second" {
		t.Error(d.Params[0].s)
	}
	if m.Reconnects.Load() != 1 {
		t.Error("reconnects", m.Reconnects.Load())
	}
}

// #146: a pool that accepts the connection but never answers mining.subscribe is given up on quickly.
func TestHandshakeTimeoutRetries(t *testing.T) {
	pool := newFakePool(t)
	c, _, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) { s.HandshakeTimeout = 300 * time.Millisecond })
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	start := time.Now()
	go c.Run(ctx)
	f := pool.accept(t)
	f.readReq(t) // subscribe, never answered
	pool.accept(t)
	if el := time.Since(start); el > 1500*time.Millisecond {
		t.Errorf("retry took %v", el)
	}
}

// #146: once subscribed, a quiet pool keeps the connection (the read loop has the long timeout).
func TestQuietPoolAfterHandshakeDoesNotReconnect(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.HandshakeTimeout = 200 * time.Millisecond
		s.ReadTimeout = 5 * time.Second
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	time.Sleep(time.Second)
	f.send(t, notifyLine("late"))
	if d := nextDoc(t, docs); d.Params[0].s != "late" || pool.count() != 1 {
		t.Error("reconnected", pool.count())
	}
}

func TestReadTimeoutReconnects(t *testing.T) {
	pool := newFakePool(t)
	c, _, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) { s.ReadTimeout = 300 * time.Millisecond })
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	pool.accept(t).handshake(t)
	pool.accept(t)
	if m.Reconnects.Load() < 1 {
		t.Error("no reconnect")
	}
}

func TestLatencyProbesAreResolvedAndNotProcessed(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) { s.ProbeInterval = 200 * time.Millisecond })
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	for i := 0; i < 2; i++ { // two probes: answered after 20 ms
		probe, raw := f.readReq(t)
		if !strings.Contains(raw, `"method": "mining.subscribe"`) {
			t.Fatalf("expected a probe, got %q", raw)
		}
		time.Sleep(20 * time.Millisecond)
		f.send(t, subResult(reqID(probe)))
	}
	f.send(t, notifyLine("after-probes"))
	d := nextDoc(t, docs)
	if d.Params[0].s != "after-probes" || !d.HasLatency {
		t.Fatalf("%s latency=%v", d.Params[0].s, d.HasLatency)
	}
	if d.LatencyMethod != "tcp" && d.LatencyMethod != "app" || d.LatencyMs <= 0 || d.LatencyMs > 1000 {
		t.Errorf("latency %v %s", d.LatencyMs, d.LatencyMethod)
	}
	if m.Templates.Load() != 1 {
		t.Error("probe responses were processed as notifications")
	}
}

func TestProbesUseAppLatencyThroughAProxyOnly(t *testing.T) {
	tr := NewLatencyTracker(true)
	tr.RecordTCPRTTUs(500, true)
	tr.RecordSend(1, 0)
	tr.TryResolve(idMsg(1), ms(40))
	if e := tr.Estimate(); e.method != "app" || e.ms != 20 {
		t.Error(e)
	}
}

func TestKeepAliveResubscribes(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.KeepAlive, s.KeepAliveEvery = true, 300*time.Millisecond
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	ka, raw := f.readReq(t)
	if !strings.Contains(raw, "mining.subscribe") {
		t.Fatal(raw)
	}
	f.send(t, subResult(reqID(ka))) // consumed by id, not a notification
	f.send(t, notifyLine("n"))
	if d := nextDoc(t, docs); d.Params[0].s != "n" {
		t.Error(d.Params[0].s)
	}
}

func TestMalformedNotifyIsSkippedWithoutReconnecting(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	f.send(t, `{"id": null, "method": "mining.notify", "params": ["short"]}`+"\n"+"not json\n"+notifyLine("ok"))
	if d := nextDoc(t, docs); d.Params[0].s != "ok" || m.NotifyMalformed.Load() != 1 || pool.count() != 1 {
		t.Error("malformed handling")
	}
}

func TestUserAgentAndUserpassSplit(t *testing.T) {
	ua := "cgminer/4.12.1"
	pool := newFakePool(t)
	c, _, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.UserAgent, s.UserPass = &ua, "worker.001"
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	sub, raw := f.readReq(t)
	if !strings.Contains(raw, `"params": ["cgminer/4.12.1"]`) {
		t.Error(raw)
	}
	f.send(t, subResult(reqID(sub)))
	_, raw = f.readReq(t)
	if !strings.Contains(raw, `"params": ["worker.001"]}`) { // Python: "worker.001".split(":") -> one element
		t.Error(raw)
	}
}

func TestParseStratumURL(t *testing.T) {
	for _, bad := range []string{"tcp://h:1", "stratum+tcp://h", "stratum+tcp://:1", "stratum+tcp://h:1/x", "stratum+tcp://h:99999"} {
		if _, _, err := parseStratumURL(bad); err == nil {
			t.Error(bad)
		}
	}
	if h, p, err := parseStratumURL("stratum+tcp://Pool.Example:3333"); err != nil || h != "Pool.Example" || p != 3333 {
		t.Error(h, p, err)
	}
}

// ── SOCKS5 ───────────────────────────────────────────────────────────────────────────────────────────────────────

// fakeSOCKS5 accepts one CONNECT, records the request and forwards to target.
func fakeSOCKS5(t *testing.T, target string, reqs chan []byte) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				buf := make([]byte, 3)
				if _, err := io.ReadFull(c, buf); err != nil {
					return
				}
				_, _ = c.Write([]byte{5, 0})
				hdr := make([]byte, 4)
				_, _ = io.ReadFull(c, hdr)
				var addr []byte
				switch hdr[3] {
				case 1:
					addr = make([]byte, 4)
				case 4:
					addr = make([]byte, 16)
				case 3:
					l := make([]byte, 1)
					_, _ = io.ReadFull(c, l)
					addr = append(l, make([]byte, l[0])...)
					_, _ = io.ReadFull(c, addr[1:])
					addr = addr[:]
				}
				if hdr[3] != 3 {
					_, _ = io.ReadFull(c, addr)
				}
				port := make([]byte, 2)
				_, _ = io.ReadFull(c, port)
				reqs <- append(append(hdr, addr...), port...)
				up, err := net.Dial("tcp", target)
				if err != nil {
					_, _ = c.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
					return
				}
				defer up.Close()
				_, _ = c.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0})
				go func() { _, _ = io.Copy(up, c) }()
				_, _ = io.Copy(c, up)
			}(c)
		}
	}()
	return ln.Addr().String()
}

func TestCollectsThroughASOCKS5Proxy(t *testing.T) {
	pool := newFakePool(t)
	reqs := make(chan []byte, 4)
	proxy := fakeSOCKS5(t, pool.ln.Addr().String(), reqs)
	ph, pp, _ := net.SplitHostPort(proxy)
	port, _ := strconv.Atoi(pp)
	_, poolPort, _ := net.SplitHostPort(pool.ln.Addr().String())
	c, docs, m, cancel := testCollector(t, "stratum+tcp://pool.invalid:"+poolPort, func(s *StratumConfig) {
		s.UseProxy, s.ProxyHost, s.ProxyPort = true, ph, port
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	req := <-reqs
	if req[1] != 1 || req[3] != 3 || string(req[5:5+req[4]]) != "pool.invalid" { // CONNECT by name (rdns)
		t.Errorf("socks request % x", req)
	}
	f.handshake(t)
	f.send(t, notifyLine("via-proxy"))
	d := nextDoc(t, docs)
	if d.Params[0].s != "via-proxy" {
		t.Error(d.Params[0].s)
	}
	if !m.KernelTimestamps.Load() {
		t.Log("kernel timestamps unavailable on the proxied socket here")
	}
	if d.HasLatency && d.LatencyMethod != "app" { // tcp RTT would only measure the local hop
		t.Error("tcp latency through a proxy")
	}
}

func TestSOCKS5HandshakeErrors(t *testing.T) {
	for _, reply := range [][]byte{{5, 2}, {4, 0}, {5, 0, 5, 5, 0, 1, 0, 0, 0, 0, 0, 0}} {
		a, b := net.Pipe()
		go func() {
			buf := make([]byte, 64)
			_, _ = b.Read(buf)
			_, _ = b.Write(reply[:2])
			if len(reply) > 2 {
				_, _ = b.Read(buf)
				_, _ = b.Write(reply[2:])
			}
			b.Close()
		}()
		if err := socks5Handshake(a, "10.0.0.1", 3333); err == nil {
			t.Errorf("reply % x: expected an error", reply)
		}
		a.Close()
	}
}

// ── miner-relay mode ─────────────────────────────────────────────────────────────────────────────────────────────

func TestRelayBetweenMinerAndPool(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	defer cancel()
	events := make(chan IngestEvent, 32)
	c.Event = func(e IngestEvent) { events <- e }
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()
	var miner net.Conn
	var err error
	for i := 0; i < 50; i++ {
		if miner, err = net.Dial("tcp", addr); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer miner.Close()
	mr := bufio.NewReader(miner)
	readMiner := func() string {
		_ = miner.SetReadDeadline(time.Now().Add(5 * time.Second))
		l, err := mr.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	f := pool.accept(t)
	// the miner does the handshake; the relay forwards it unchanged
	sub := `{"id": 7, "method": "mining.subscribe", "params": ["miner/1.0"]}` + "\n"
	_, _ = io.WriteString(miner, sub+"\n") // the empty line is not forwarded (Python skips empty lines)
	if _, raw := f.readReq(t); raw != sub {
		t.Errorf("pool got %q", raw)
	}
	f.send(t, `{"id": 7, "result": [[], "f00d", 4], "error": null}`+"\n")
	if l := readMiner(); !strings.Contains(l, `"f00d"`) {
		t.Error(l)
	}
	f.send(t, notifyLine("relayed")+"garbage line\n")
	if l := readMiner(); !strings.Contains(l, `"relayed"`) {
		t.Error(l)
	}
	if l := readMiner(); l != "garbage line\n" { // undecodable pool lines are still relayed
		t.Error(l)
	}
	d := nextDoc(t, docs)
	if d.Params[0].s != "relayed" || d.Extranonce1.s != "f00d" || d.Extranonce2Len.s != "4" || !m.Subscribed.Load() {
		t.Errorf("doc %s en1 %s", d.Params[0].s, pyDumps(d.Extranonce1))
	}
	// mining.set_extranonce is relayed to the miner and applies to later templates, as in direct mode
	f.send(t, setExtranonceLine(`["beef", 2]`)+notifyLine("after-set"))
	if l := readMiner(); !strings.Contains(l, "mining.set_extranonce") {
		t.Error(l)
	}
	readMiner()
	if d := nextDoc(t, docs); d.Params[0].s != "after-set" || d.Extranonce1.s != "beef" || d.Extranonce2Len.s != "2" {
		t.Errorf("doc %s en1 %s", d.Params[0].s, pyDumps(d.Extranonce1))
	}
	if e := nextEvent(t, events); e.Kind != "extranonce" || e.Detail["cause"] != "set_extranonce" || e.Detail["applied"] != true {
		t.Errorf("relay extranonce event %+v", e)
	}
	// mining.configure from the miner is forwarded and recorded with the pool's reply
	conf := `{"id": 3, "method": "mining.configure", "params": [["version-rolling"], {"version-rolling.mask": "1fffe000"}]}` + "\n"
	_, _ = io.WriteString(miner, conf)
	if _, raw := f.readReq(t); raw != conf {
		t.Error(raw)
	}
	f.send(t, `{"id": 3, "result": {"version-rolling": true, "version-rolling.mask": "1fffe000"}, "error": null}`+"\n")
	readMiner()
	if e := nextEvent(t, events); e.Kind != "configure" || e.Detail["by"] != "miner" || e.Detail["replied"] != true ||
		e.Detail["params"] != `[["version-rolling"], {"version-rolling.mask": "1fffe000"}]` ||
		e.Detail["result"] != `{"version-rolling": true, "version-rolling.mask": "1fffe000"}` || e.Detail["error"] != nil ||
		e.End.Before(e.Start) {
		t.Errorf("configure event %+v", e)
	}
	// mining.set_difficulty is relayed and recorded
	f.send(t, `{"id": null, "method": "mining.set_difficulty", "params": [16384]}`+"\n")
	if l := readMiner(); !strings.Contains(l, "set_difficulty") {
		t.Error(l)
	}
	if e := nextEvent(t, events); e.Kind != "difficulty" || e.Detail["difficulty"] != int64(16384) || !e.Start.Equal(e.End) {
		t.Errorf("difficulty event %+v", e)
	}
	// submits: accepted, rejected with the pool's reason, and one the pool never answers
	submit := func(id int, job string) {
		t.Helper()
		share := fmt.Sprintf(`{"id": %d, "method": "mining.submit", "params": ["acct.worker", "%s", "00", "00", "00"]}`, id, job) + "\n"
		_, _ = io.WriteString(miner, share)
		if _, raw := f.readReq(t); raw != share {
			t.Error(raw)
		}
	}
	submit(8, "j")
	f.send(t, `{"id": 8, "result": true, "error": null}`+"\n")
	readMiner()
	submit(9, "k")
	f.send(t, `{"id": 9, "result": null, "error": [23, "Low difficulty share", null]}`+"\n")
	readMiner()
	submit(10, "m")
	for _, want := range []map[string]any{{"job_id": "j", "result": "accepted"},
		{"job_id": "k", "result": "rejected", "error": `[23, "Low difficulty share", null]`}} {
		e := nextEvent(t, events)
		if e.Kind != "share" || e.End.Before(e.Start) || len(e.Detail) != len(want) {
			t.Errorf("share event %+v", e)
		}
		for k, v := range want {
			if e.Detail[k] != v {
				t.Errorf("share event %s = %v, want %v", k, e.Detail[k], v)
			}
		}
		if strings.Contains(fmt.Sprint(e.Detail), "acct") {
			t.Error("worker name stored", e.Detail)
		}
	}
	// the miner leaves: the pool connection is closed too, and the next miner gets a fresh one
	miner.Close()
	_ = f.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := f.r.ReadString('\n'); err == nil {
		t.Error("pool connection not closed after the miner left")
	}
	// the unanswered submit is recorded as no_reply when the session ends, before the session record
	if e := nextEvent(t, events); e.Kind != "share" || e.Detail["job_id"] != "m" || e.Detail["result"] != "no_reply" {
		t.Errorf("no-reply share event %+v", e)
	}
	// the relayed connection is recorded as a session: two templates, ended by the miner leaving, with share totals
	if e := nextEvent(t, events); e.Kind != "session" || e.Templates != 2 || e.Detail["relay"] != true ||
		e.Detail["subscribed_at"] != nil || e.Detail["end"] == "shutdown" || e.Detail["end_cause"] != "miner_closed" ||
		e.Detail["submits"] != 3 || e.Detail["accepted"] != 1 || e.Detail["rejected"] != 1 || e.Detail["no_reply"] != 1 {
		t.Errorf("relay session event %+v", e)
	}
	miner2, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer miner2.Close()
	pool.accept(t)
}

// A miner that stops reading must not stall collection: the relay queue fills, the session ends, and the pool's
// notifications up to that point were all collected.
func TestRelayMinerNotReadingDoesNotBlockCollection(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), nil)
	defer cancel()
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()
	var miner net.Conn
	for i := 0; i < 50; i++ {
		var err error
		if miner, err = net.Dial("tcp", addr); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	defer miner.Close()
	if tc, ok := miner.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(4096)
	}
	f := pool.accept(t)
	go func() {
		for i := 0; i < 20000; i++ {
			if _, err := io.WriteString(f, notifyLine(strconv.Itoa(i))); err != nil {
				return
			}
		}
	}()
	got := 0
	deadline := time.After(10 * time.Second)
	for got < 4096 {
		select {
		case <-docs:
			got++
		case <-deadline:
			t.Fatalf("collection stalled after %d documents", got)
		}
	}
}

func TestReplicaStartDelay(t *testing.T) {
	cases := []struct {
		replica string
		stagger time.Duration
		want    time.Duration
	}{
		{"a", 30 * time.Second, 0},
		{"b", 30 * time.Second, 30 * time.Second},
		{"c", 30 * time.Second, 60 * time.Second},
		{"b", 0, 0},                // off by default
		{"0", 30 * time.Second, 0}, // StatefulSet ordinals
		{"1", 30 * time.Second, 30 * time.Second},
		{"2", 30 * time.Second, 60 * time.Second},
		{"h0", 30 * time.Second, 0}, // a prefix before the ordinal: staggered by the digit
		{"h1", 30 * time.Second, 30 * time.Second},
		{"new2", 30 * time.Second, 60 * time.Second},
		{"h1", 0, 0},
		{"replica-2", 30 * time.Second, 0}, // anything else: no stagger
		{"h12", 30 * time.Second, 0},
		{"H1", 30 * time.Second, 0},
		{"relay", 30 * time.Second, 0},
		{"idle", 30 * time.Second, 0},
		{"B", 30 * time.Second, 0},
		{"", 30 * time.Second, 0},
	}
	for _, c := range cases {
		if got := replicaStartDelay(c.replica, c.stagger); got != c.want {
			t.Errorf("replicaStartDelay(%q, %v) = %v, want %v", c.replica, c.stagger, got, c.want)
		}
	}
}

func TestStaggeredStartWaitsBeforeTheFirstConnection(t *testing.T) {
	pool := newFakePool(t)
	c, _, _, cancel := testCollector(t, poolURL(pool), func(cfg *StratumConfig) { cfg.StartDelay = 400 * time.Millisecond })
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	defer cancel()
	start := time.Now()
	go c.Run(ctx)
	select {
	case <-pool.conns:
		t.Fatal("connected before the start delay")
	case <-time.After(250 * time.Millisecond):
	}
	pool.accept(t)
	if waited := time.Since(start); waited < 400*time.Millisecond {
		t.Errorf("connected after %v, want >= 400ms", waited)
	}
}

func TestStaggeredStartStopsOnCancel(t *testing.T) {
	pool := newFakePool(t)
	c, _, _, cancel := testCollector(t, poolURL(pool), func(cfg *StratumConfig) { cfg.StartDelay = time.Hour })
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { c.Run(ctx); close(done) }()
	stop()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run didn't return on cancel during the start delay")
	}
}

func TestDocumentsCarryTheCollectorSiteAndReplica(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), func(cfg *StratumConfig) { cfg.Site, cfg.Replica = "s1", "b" })
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	defer cancel()
	go c.Run(ctx)
	f := pool.accept(t)
	f.handshake(t)
	f.send(t, notifyLine("j1"))
	if d := nextDoc(t, docs); d.Site != "s1" || d.Replica != "b" {
		t.Errorf("site %q replica %q", d.Site, d.Replica)
	}
}

// #521: mining.ping notifications faster than ReadTimeout / NotifyTimeout must not keep a wedged session alive.
func TestNotifyTimeoutReconnectsDespiteMiningPingNotifications(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 250 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	defer cancel()
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)

	// Verify the collector never replies to ping notifications (null / omitted id) and disconnects after NotifyTimeout.
	clientData := make(chan string, 4)
	go func() {
		for {
			l, err := f.r.ReadString('\n')
			if err != nil {
				close(clientData)
				return
			}
			clientData <- l
		}
	}()
	stopPings := make(chan struct{})
	pingsDone := make(chan struct{})
	go func() {
		defer close(pingsDone)
		tick := time.NewTicker(40 * time.Millisecond)
		defer tick.Stop()
		for i := 0; ; i++ {
			select {
			case <-stopPings:
				return
			case <-tick.C:
				line := `{"id": null, "method": "mining.ping", "params": []}` + "\n"
				if i%2 == 1 {
					line = `{"method": "mining.ping", "params": []}` + "\n"
				}
				if _, err := io.WriteString(f, line); err != nil {
					return
				}
			}
		}
	}()

	e := nextEvent(t, events)
	close(stopPings)
	<-pingsDone
	if e.Kind != "session" || e.Templates != 0 {
		t.Fatalf("unexpected session event: %+v", e)
	}
	if e.Detail["subscribed_at"] == nil {
		t.Errorf("expected subscribed_at to be set: %+v", e)
	}
	if end, _ := e.Detail["end"].(string); !strings.HasPrefix(end, "no mining.notify for ") {
		t.Errorf("session end = %q, want prefix %q", end, "no mining.notify for ")
	}
	for l := range clientData {
		t.Errorf("unexpected client reply to mining.ping notification: %q", l)
	}

	// Reconnects cleanly and resumes collecting templates.
	f2 := pool.accept(t)
	f2.handshake(t)
	f2.send(t, notifyLine("recovered"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "recovered" {
		t.Errorf("got job %q, want recovered", d.Params[pJobID].s)
	}
	if m.Reconnects.Load() < 1 {
		t.Errorf("reconnects = %d, want >= 1", m.Reconnects.Load())
	}
}

// #521: responses to periodic latency probes and keep-alive subscribes must not suppress notify-timeout reconnects.
func TestNotifyTimeoutReconnectsDespiteProbeAndKeepAliveReplies(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 300 * time.Millisecond
		s.ProbeInterval = 60 * time.Millisecond
		s.KeepAlive = true
		s.KeepAliveEvery = 90 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	defer cancel()
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	f.send(t, notifyLine("initial"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "initial" {
		t.Fatalf("got %q", d.Params[pJobID].s)
	}

	// Answer every subscribe probe / keep-alive until the collector drops the connection on NotifyTimeout.
	answered := make(chan int, 1)
	go func() {
		n := 0
		for {
			_ = f.SetReadDeadline(time.Now().Add(2 * time.Second))
			l, err := f.r.ReadString('\n')
			if err != nil {
				answered <- n
				return
			}
			v, err := pyLoads([]byte(l))
			if err != nil {
				continue
			}
			if _, err := io.WriteString(f, subResult(reqID(v))); err != nil {
				answered <- n
				return
			}
			n++
		}
	}()

	e := nextEvent(t, events)
	if n := <-answered; n < 2 {
		t.Errorf("expected at least 2 probe/keep-alive replies before timeout, got %d", n)
	}
	if e.Kind != "session" || e.Templates != 1 {
		t.Fatalf("unexpected session event: %+v", e)
	}
	if end, _ := e.Detail["end"].(string); !strings.HasPrefix(end, "no mining.notify for ") {
		t.Errorf("session end = %q, want prefix %q", end, "no mining.notify for ")
	}
	f2 := pool.accept(t)
	f2.handshake(t)
	if m.Reconnects.Load() < 1 {
		t.Errorf("reconnects = %d, want >= 1", m.Reconnects.Load())
	}
}

// A normal mining.notify stream refreshes lastNotify and must not trigger spurious reconnects past NotifyTimeout.
func TestNormalNotifyStreamDoesNotTriggerNotifyTimeout(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 200 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	for i := 0; i < 10; i++ { // 10 * 55 ms = 550 ms > 2.5 * NotifyTimeout
		f.send(t, notifyLine(fmt.Sprintf("j%d", i)))
		d := nextDoc(t, docs)
		if d.Params[pJobID].s != fmt.Sprintf("j%d", i) {
			t.Fatalf("got %q, want j%d", d.Params[pJobID].s, i)
		}
		time.Sleep(55 * time.Millisecond)
	}
	if pool.count() != 1 || m.Reconnects.Load() != 0 {
		t.Errorf("spurious reconnect: conns=%d reconnects=%d", pool.count(), m.Reconnects.Load())
	}
}

// NotifyTimeout == 0 disables notify-inactivity reconnects: non-notify traffic keeps the session alive.
func TestNotifyTimeoutZeroDisablesReconnect(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 250 * time.Millisecond
		s.NotifyTimeout = 0
		s.RetryDelay = 50 * time.Millisecond
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	for i := 0; i < 7; i++ { // 7 * 75 ms = 525 ms > 2 * ReadTimeout
		f.send(t, `{"id": null, "method": "mining.ping", "params": []}`+"\n")
		time.Sleep(75 * time.Millisecond)
	}
	f.send(t, notifyLine("still-alive"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "still-alive" {
		t.Errorf("got %q, want still-alive", d.Params[pJobID].s)
	}
	if pool.count() != 1 || m.Reconnects.Load() != 0 {
		t.Errorf("unexpected reconnect with NotifyTimeout=0: conns=%d reconnects=%d", pool.count(), m.Reconnects.Load())
	}
}

// #521: mining.ping with a non-null id receives a "pong" reply, yet still triggers NotifyTimeout without mining.notify.
func TestMiningPingWithIDRepliesPongAndStillTimesOut(t *testing.T) {
	pool := newFakePool(t)
	c, _, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 300 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	defer cancel()
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)

	for _, tc := range []struct {
		ping string
		want string
	}{
		{`{"id": 42, "method": "mining.ping", "params": []}` + "\n", `{"id": 42, "result": "pong", "error": null}` + "\n"},
		{`{"id": "p-1", "method": "mining.ping", "params": []}` + "\n", `{"id": "p-1", "result": "pong", "error": null}` + "\n"},
	} {
		f.send(t, tc.ping)
		_, raw := f.readReq(t)
		if raw != tc.want {
			t.Errorf("pong reply = %q, want %q", raw, tc.want)
		}
	}

	// Keep sending pings until NotifyTimeout fires.
	stopPings := make(chan struct{})
	go func() {
		tick := time.NewTicker(40 * time.Millisecond)
		defer tick.Stop()
		for id := 100; ; id++ {
			select {
			case <-stopPings:
				return
			case <-tick.C:
				if _, err := io.WriteString(f, fmt.Sprintf(`{"id": %d, "method": "mining.ping", "params": []}`+"\n", id)); err != nil {
					return
				}
			}
		}
	}()
	// Drain pong replies so the collector's write buffer never blocks.
	go func() {
		for {
			if _, err := f.r.ReadString('\n'); err != nil {
				return
			}
		}
	}()

	e := nextEvent(t, events)
	close(stopPings)
	if e.Kind != "session" {
		t.Fatalf("unexpected event: %+v", e)
	}
	if end, _ := e.Detail["end"].(string); !strings.HasPrefix(end, "no mining.notify for ") {
		t.Errorf("session end = %q, want prefix %q", end, "no mining.notify for ")
	}
	pool.accept(t).handshake(t)
	if m.Reconnects.Load() < 1 {
		t.Errorf("reconnects = %d, want >= 1", m.Reconnects.Load())
	}
}

// Relay mode stays transparent: mining.ping is forwarded to the miner without the collector injecting a "pong" reply,
// and NotifyTimeout does not tear down an active miner's relayed session.
func TestRelayForwardsMiningPingWithoutReplyingOrTimingOut(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 150 * time.Millisecond
	})
	defer cancel()
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()

	var miner net.Conn
	var err error
	for i := 0; i < 50; i++ {
		if miner, err = net.Dial("tcp", addr); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer miner.Close()
	mr := bufio.NewReader(miner)
	f := pool.accept(t)

	// Watch the pool socket to ensure the collector never injects a "pong" reply on the miner's behalf.
	poolGot := make(chan string, 4)
	go func() {
		for {
			l, err := f.r.ReadString('\n')
			if err != nil {
				return
			}
			poolGot <- l
		}
	}()

	ping := `{"id": 99, "method": "mining.ping", "params": []}` + "\n"
	for i := 0; i < 6; i++ { // 6 * 45 ms = 270 ms > NotifyTimeout
		f.send(t, ping)
		_ = miner.SetReadDeadline(time.Now().Add(2 * time.Second))
		l, err := mr.ReadString('\n')
		if err != nil || l != ping {
			t.Fatalf("miner read %q (%v), want %q", l, err, ping)
		}
		time.Sleep(45 * time.Millisecond)
	}
	select {
	case unexpected := <-poolGot:
		t.Fatalf("collector injected reply on relay connection: %q", unexpected)
	default:
	}

	f.send(t, notifyLine("after-pings"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "after-pings" {
		t.Errorf("got %q, want after-pings", d.Params[pJobID].s)
	}
}

func TestLastNotifyHeightTracksParsedBIP34Height(t *testing.T) {
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), nil)
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	if h := m.LastNotifyHeight.Load(); h != 0 {
		t.Fatalf("height before first notify = %d, want 0", h)
	}

	notifyWithCB1 := func(job, cb1 string) string {
		return `{"id": null, "method": "mining.notify", "params": ["` + job + `", "` + strings.Repeat("11", 32) + `", "` +
			cb1 + `", "ffffffff", [], "20000000", "1702e5b4", "69d72a43", true]}` + "\n"
	}

	// Normal notify sets height from coinbase1 BIP34 (testCB1 = 975507).
	f.send(t, notifyLine("j1"))
	if d := nextDoc(t, docs); d.Height != 975507 {
		t.Fatalf("doc height = %d, want 975507", d.Height)
	}
	if h := m.LastNotifyHeight.Load(); h != 975507 {
		t.Errorf("height after j1 = %d, want 975507", h)
	}

	// Malformed notify (quarantined) and non-notify messages must not overwrite LastNotifyHeight.
	// Use a mining.ping with an id as a synchronization barrier (pong is sent after earlier lines are processed).
	f.send(t, `{"id": null, "method": "mining.notify", "params": ["bad"]}`+"\n")
	f.send(t, `{"id": null, "method": "mining.set_difficulty", "params": [2048]}`+"\n")
	f.send(t, `{"id": 77, "method": "mining.ping", "params": []}`+"\n")
	if resp, _ := f.readReq(t); reqID(resp) != "77" {
		t.Fatalf("expected pong for id 77, got %s", pyDumps(resp))
	}
	if m.NotifyMalformed.Load() != 1 {
		t.Errorf("malformed = %d, want 1", m.NotifyMalformed.Load())
	}
	if h := m.LastNotifyHeight.Load(); h != 975507 {
		t.Errorf("height after malformed/non-notify = %d, want 975507", h)
	}

	// Next valid notify with height 975508 (0x0ee294) advances the metric.
	cbNext := "01000000" + "01" + strings.Repeat("00", 32) + "ffffffff" + "4b0394e20e" + strings.Repeat("00", 8)
	f.send(t, notifyWithCB1("j2", cbNext))
	if d := nextDoc(t, docs); d.Height != 975508 {
		t.Fatalf("doc height = %d, want 975508", d.Height)
	}
	if h := m.LastNotifyHeight.Load(); h != 975508 {
		t.Errorf("height after j2 = %d, want 975508", h)
	}

	// Valid notify with unparseable BIP34 coinbase1 records 0.
	f.send(t, notifyWithCB1("j3", "deadbeef"))
	if d := nextDoc(t, docs); d.Height != 0 {
		t.Fatalf("doc height = %d, want 0", d.Height)
	}
	if h := m.LastNotifyHeight.Load(); h != 0 {
		t.Errorf("height after unparseable cb1 = %d, want 0", h)
	}
}

func TestNextProbeDelay(t *testing.T) {
	directWarmupWant := 2 * time.Second
	if !tcpInfoSupported {
		directWarmupWant = 60 * time.Second
	}
	cases := []struct {
		name       string
		cfg        StratumConfig
		warmupLeft int
		want       time.Duration
	}{
		{
			name:       "direct-warmup-active",
			cfg:        StratumConfig{ProbeInterval: 60 * time.Second, WarmupProbes: 5, WarmupInterval: 2 * time.Second},
			warmupLeft: 5,
			want:       directWarmupWant,
		},
		{
			name:       "warmup-finished",
			cfg:        StratumConfig{ProbeInterval: 60 * time.Second, WarmupProbes: 5, WarmupInterval: 2 * time.Second},
			warmupLeft: 0,
			want:       60 * time.Second,
		},
		{
			name:       "warmup-probes-zero",
			cfg:        StratumConfig{ProbeInterval: 60 * time.Second, WarmupProbes: 0, WarmupInterval: 2 * time.Second},
			warmupLeft: 5,
			want:       60 * time.Second,
		},
		{
			name:       "proxied-skips-warmup",
			cfg:        StratumConfig{UseProxy: true, ProbeInterval: 60 * time.Second, WarmupProbes: 5, WarmupInterval: 2 * time.Second},
			warmupLeft: 5,
			want:       60 * time.Second,
		},
		{
			name:       "warmup-interval-zero",
			cfg:        StratumConfig{ProbeInterval: 60 * time.Second, WarmupProbes: 5, WarmupInterval: 0},
			warmupLeft: 5,
			want:       60 * time.Second,
		},
		{
			name:       "warmup-never-slower-than-probe-interval",
			cfg:        StratumConfig{ProbeInterval: 200 * time.Millisecond, WarmupProbes: 5, WarmupInterval: 2 * time.Second},
			warmupLeft: 5,
			want:       200 * time.Millisecond,
		},
	}
	for _, tc := range cases {
		c := &Collector{cfg: tc.cfg}
		if got := c.nextProbeDelay(tc.warmupLeft); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

// Direct connections with warmup enabled send a rate-limited burst of warmup probes on initial connect and again
// after every reconnect, then settle into the steady-state ProbeInterval.
func TestWarmupProbesOnConnectAndReconnect(t *testing.T) {
	if !tcpInfoSupported {
		t.Skip("TCP_INFO warmup is Linux-only")
	}
	pool := newFakePool(t)
	c, docs, m, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ProbeInterval = 250 * time.Millisecond
		s.WarmupProbes = 4
		s.WarmupInterval = 25 * time.Millisecond
		s.RetryDelay = 20 * time.Millisecond
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	expectWarmupThenSteady := func(f *fakeConn, label string) {
		t.Helper()
		f.handshake(t)
		start := time.Now()
		for i := 0; i < 4; i++ {
			probe, raw := f.readReq(t)
			if !strings.Contains(raw, `"method": "mining.subscribe"`) {
				t.Fatalf("%s probe %d: expected mining.subscribe, got %q", label, i, raw)
			}
			f.send(t, subResult(reqID(probe)))
		}
		elapsed := time.Since(start)
		if elapsed < 60*time.Millisecond {
			t.Errorf("%s: 4 warmup probes finished too fast (%v); expected rate-limiting at ~25ms", label, elapsed)
		}
		if elapsed > 1500*time.Millisecond {
			t.Errorf("%s: 4 warmup probes took %v, expected well below steady-state cadence", label, elapsed)
		}
		// After WarmupProbes, cadence must switch to steady-state ProbeInterval (250 ms) and continue probing.
		afterWarmup := time.Now()
		steady, raw := f.readReq(t)
		steadyGap := time.Since(afterWarmup)
		if !strings.Contains(raw, `"method": "mining.subscribe"`) {
			t.Fatalf("%s steady probe: expected mining.subscribe, got %q", label, raw)
		}
		if steadyGap < 150*time.Millisecond {
			t.Errorf("%s: 5th probe arrived too soon (%v); expected steady-state ProbeInterval ~250ms", label, steadyGap)
		}
		if steadyGap > 1500*time.Millisecond {
			t.Errorf("%s: 5th probe took %v, expected ~250ms", label, steadyGap)
		}
		f.send(t, subResult(reqID(steady)))
	}

	// Initial connect.
	f1 := pool.accept(t)
	expectWarmupThenSteady(f1, "connect")
	f1.send(t, notifyLine("warm1"))
	d := nextDoc(t, docs)
	if d.Params[pJobID].s != "warm1" || !d.HasLatency {
		t.Fatalf("warm1: job=%q hasLatency=%v", d.Params[pJobID].s, d.HasLatency)
	}
	if m.Templates.Load() != 1 {
		t.Errorf("templates = %d, want 1 (warmup replies must not be treated as templates)", m.Templates.Load())
	}

	// Disconnect and verify warmup runs again on reconnect, followed by steady-state probing.
	f1.Close()
	f2 := pool.accept(t)
	expectWarmupThenSteady(f2, "reconnect")
	f2.send(t, notifyLine("warm2"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "warm2" || !d.HasLatency {
		t.Fatalf("warm2: job=%q hasLatency=%v", d.Params[pJobID].s, d.HasLatency)
	}
}

// Warmup probes must not fire when probing is disabled (ProbeInterval == 0), warmup is off by default, or through
// a SOCKS5 proxy.
func TestWarmupDisabledWhenProbesOffOrProxied(t *testing.T) {
	t.Run("probes-disabled", func(t *testing.T) {
		pool := newFakePool(t)
		c, _, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
			s.ProbeInterval = 0
			s.WarmupProbes = 4
			s.WarmupInterval = 20 * time.Millisecond
		})
		defer cancel()
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go c.Run(ctx)

		f := pool.accept(t)
		f.handshake(t)
		_ = f.SetReadDeadline(time.Now().Add(120 * time.Millisecond))
		if line, err := f.r.ReadString('\n'); err == nil {
			t.Fatalf("unexpected probe with ProbeInterval=0: %q", line)
		} else if !isTimeout(err) {
			t.Fatalf("expected timeout, got %v", err)
		}
	})

	t.Run("default-off", func(t *testing.T) {
		pool := newFakePool(t)
		c, _, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
			s.ProbeInterval = 5 * time.Second
			s.WarmupProbes = 0
			s.WarmupInterval = 20 * time.Millisecond
		})
		defer cancel()
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go c.Run(ctx)

		f := pool.accept(t)
		f.handshake(t)
		_ = f.SetReadDeadline(time.Now().Add(120 * time.Millisecond))
		if line, err := f.r.ReadString('\n'); err == nil {
			t.Fatalf("unexpected warmup probe with WarmupProbes=0: %q", line)
		} else if !isTimeout(err) {
			t.Fatalf("expected timeout, got %v", err)
		}
	})

	t.Run("proxied", func(t *testing.T) {
		pool := newFakePool(t)
		reqs := make(chan []byte, 4)
		proxy := fakeSOCKS5(t, pool.ln.Addr().String(), reqs)
		ph, pp, _ := net.SplitHostPort(proxy)
		port, _ := strconv.Atoi(pp)
		_, poolPort, _ := net.SplitHostPort(pool.ln.Addr().String())
		c, _, _, cancel := testCollector(t, "stratum+tcp://pool.invalid:"+poolPort, func(s *StratumConfig) {
			s.UseProxy, s.ProxyHost, s.ProxyPort = true, ph, port
			s.ProbeInterval = 5 * time.Second
			s.WarmupProbes = 4
			s.WarmupInterval = 20 * time.Millisecond
		})
		defer cancel()
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go c.Run(ctx)

		f := pool.accept(t)
		<-reqs
		f.handshake(t)
		_ = f.SetReadDeadline(time.Now().Add(120 * time.Millisecond))
		if line, err := f.r.ReadString('\n'); err == nil {
			t.Fatalf("unexpected warmup probe through SOCKS5 proxy: %q", line)
		} else if !isTimeout(err) {
			t.Fatalf("expected timeout, got %v", err)
		}
	})
}

// Disconnecting or shutting down mid-warmup stops the session background goroutine cleanly with no leaks.
func TestWarmupCleanShutdownMidBurstAndNoGoroutineLeaks(t *testing.T) {
	if !tcpInfoSupported {
		t.Skip("TCP_INFO warmup is Linux-only")
	}
	pool := newFakePool(t)
	c, _, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ProbeInterval = 5 * time.Second
		s.WarmupProbes = 20
		s.WarmupInterval = 20 * time.Millisecond
		s.RetryDelay = 15 * time.Millisecond
	})
	defer cancel()

	// Warm up runtime and record goroutine count with only the fakePool listener running.
	runtime.GC()
	baseGoroutines := runtime.NumGoroutine()

	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		c.Run(ctx)
		close(done)
	}()

	// Repeatedly disconnect mid-warmup burst across several reconnects.
	for cycle := 0; cycle < 5; cycle++ {
		f := pool.accept(t)
		f.handshake(t)
		for i := 0; i < 2; i++ {
			probe, _ := f.readReq(t)
			f.send(t, subResult(reqID(probe)))
		}
		f.Close()
	}

	// Cancel context mid-warmup on one more session and verify Run exits promptly.
	f := pool.accept(t)
	f.handshake(t)
	probe, _ := f.readReq(t)
	f.send(t, subResult(reqID(probe)))
	stop()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not exit promptly when cancelled mid-warmup")
	}

	// Allow runtime scheduler to settle and verify no sessionBackground goroutines leaked.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+2 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("goroutine leak: got %d, baseline %d", runtime.NumGoroutine(), baseGoroutines)
}

// On Linux direct connections, resolving a probe response samples TCP_INFO immediately (so the updated kernel
// tcpi_rtt from that probe's ACK is visible to the very next template without waiting for the next outbound write).
func TestSampleTCPRTTUpdatedOnResponseReceipt(t *testing.T) {
	if !tcpInfoSupported {
		t.Skip("TCP_INFO is Linux-only")
	}
	pool := newFakePool(t)
	c, docs, _, cancel := testCollector(t, poolURL(pool), func(s *StratumConfig) {
		s.ProbeInterval = 5 * time.Second
		s.WarmupProbes = 1
		s.WarmupInterval = 80 * time.Millisecond
	})
	defer cancel()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	// Barrier: receiving "sync" proves handshake() (and its sampleTCPRTT calls) finished and the read loop is active.
	f.send(t, notifyLine("sync"))
	if d := nextDoc(t, docs); d.Params[pJobID].s != "sync" {
		t.Fatalf("got job %q, want sync", d.Params[pJobID].s)
	}

	// Plant a sentinel before the warmup probe fires so we can wait until send()'s post-write sampleTCPRTT finishes.
	const sentinelNs int64 = 29_000_000_000
	c.tracker.mu.Lock()
	c.tracker.tcpRTT = sentinelNs
	c.tracker.mu.Unlock()

	probe, _ := f.readReq(t)
	deadline := time.Now().Add(2 * time.Second)
	for {
		c.tracker.mu.Lock()
		cur := c.tracker.tcpRTT
		c.tracker.mu.Unlock()
		if cur != sentinelNs {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("send() did not finish post-write sampleTCPRTT")
		}
		time.Sleep(time.Millisecond)
	}

	// Now send()'s sampleTCPRTT is guaranteed complete and no further send() will run for ProbeInterval (5 s).
	c.tracker.mu.Lock()
	c.tracker.tcpRTT = 0
	c.tracker.mu.Unlock()

	// Send the probe reply immediately followed by a notify: only response-receipt sampling can repopulate tcpRTT.
	f.send(t, subResult(reqID(probe))+notifyLine("after-reply"))
	d := nextDoc(t, docs)
	if d.Params[pJobID].s != "after-reply" {
		t.Fatalf("got job %q, want after-reply", d.Params[pJobID].s)
	}
	if !d.HasLatency || d.LatencyMethod != "tcp" || d.LatencyMs <= 0 {
		t.Errorf("expected tcp latency sampled on probe reply, got has=%v method=%q ms=%v",
			d.HasLatency, d.LatencyMethod, d.LatencyMs)
	}
}
