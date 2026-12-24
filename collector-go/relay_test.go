package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// startRelay runs a relay and connects one miner; it returns the pool side of the relayed connection.
func startRelay(t *testing.T, ctx context.Context) (*fakeConn, net.Conn, chan IngestEvent) {
	t.Helper()
	pool := newFakePool(t)
	c, _, _, _ := testCollector(t, poolURL(pool), nil)
	events := make(chan IngestEvent, 32)
	c.Event = func(e IngestEvent) { events <- e }
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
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
	t.Cleanup(func() { miner.Close() })
	return pool.accept(t), miner, events
}

// The pool closing a relayed connection is recorded as such (not as the miner leaving), and a pending submit and
// configure become no-reply rows.
func TestRelayRecordsThePoolClosing(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	f, miner, events := startRelay(t, ctx)
	conf := `{"id": "c1", "method": "mining.configure", "params": [["version-rolling"], {}]}` + "\n"
	share := `{"id": "s1", "method": "mining.submit", "params": ["w", "j9", "00", "00", "00"]}` + "\n"
	_, _ = io.WriteString(miner, conf+share)
	f.readReq(t)
	f.readReq(t)
	f.Close()
	got := map[string]IngestEvent{}
	for len(got) < 3 {
		e := nextEvent(t, events)
		got[e.Kind] = e
	}
	if e := got["configure"]; e.Detail["by"] != "miner" || e.Detail["replied"] != false || e.Detail["result"] != nil {
		t.Errorf("configure %+v", e)
	}
	if e := got["share"]; e.Detail["job_id"] != "j9" || e.Detail["result"] != "no_reply" {
		t.Errorf("share %+v", e)
	}
	if e := got["session"]; e.Detail["end_cause"] != "pool_closed" || e.Detail["submits"] != 1 || e.Detail["no_reply"] != 1 {
		t.Errorf("session %+v", e)
	}
}

// A shutdown ends the relay session with end_cause shutdown.
func TestRelayShutdownEndCause(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	_, _, events := startRelay(t, ctx)
	stop()
	if e := nextEvent(t, events); e.Kind != "session" || e.Detail["end_cause"] != "shutdown" || e.Detail["end"] != "shutdown" {
		t.Errorf("session %+v", e)
	}
}

func TestRelayEndCause(t *testing.T) {
	live := context.Background()
	done, cancel := context.WithCancel(context.Background())
	cancel()
	cases := []struct {
		ctx  context.Context
		err  error
		want string
	}{
		{live, &relayErr{"miner", fmt.Errorf("client: %w", io.EOF)}, "miner_closed"},
		{live, &relayErr{"miner", fmt.Errorf("sending to client: %w", &net.OpError{Err: os.NewSyscallError("write", syscall.EPIPE)})}, "miner_closed"},
		{live, &relayErr{"pool", fmt.Errorf("pool: %w", syscall.ECONNRESET)}, "pool_closed"},
		{live, &relayErr{"pool", fmt.Errorf("pool: %w", os.ErrDeadlineExceeded)}, "error"},
		{live, &relayErr{"miner", fmt.Errorf("client: %w", os.ErrDeadlineExceeded)}, "error"},
		{live, &relayErr{"miner", errors.New("miner is not reading (relay queue full)")}, "error"},
		{live, errors.New("other"), "error"},
		{done, &relayErr{"pool", io.EOF}, "shutdown"},
	}
	for _, c := range cases {
		if got := relayEndCause(c.ctx, c.err); got != c.want {
			t.Errorf("%v: %s, want %s", c.err, got, c.want)
		}
	}
}

// Requests the pool doesn't answer within shareReplyTimeout are recorded as no_reply when the miner sends the next.
func TestRelayRecorderTimesOutOldSubmits(t *testing.T) {
	var got []IngestEvent
	c := &Collector{metrics: &Metrics{}, log: quietLog, Event: func(e IngestEvent) { got = append(got, e) }}
	r := newRelayRecorder(c)
	t0 := time.Now()
	sub := func(id int, at time.Time) {
		r.fromMiner(line{b: []byte(fmt.Sprintf(`{"id": %d, "method": "mining.submit", "params": ["w", "j%d"]}`, id, id)), ts: at.UnixNano()})
	}
	sub(1, t0)
	sub(2, t0.Add(shareReplyTimeout+time.Second))
	if len(got) != 1 || got[0].Detail["job_id"] != "j1" || got[0].Detail["result"] != "no_reply" {
		t.Fatalf("%+v", got)
	}
	// a late reply to the timed-out submit is not matched; the pending one still is
	r.fromPool(pyValue{kind: pyDict, items: []pyValue{pyString("id"), pyIntOf(1), pyString("result"), {kind: pyTrue}}}, line{ts: t0.Add(2 * shareReplyTimeout).UnixNano()})
	r.fromPool(pyValue{kind: pyDict, items: []pyValue{pyString("id"), pyIntOf(2), pyString("result"), {kind: pyTrue}}}, line{ts: t0.UnixNano()})
	if len(got) != 2 || got[1].Detail["job_id"] != "j2" || got[1].Detail["result"] != "accepted" || !got[1].End.Equal(got[1].Start) {
		t.Fatalf("%+v", got) // the reply's clock is earlier than the submit's: ended_at is clamped to started_at
	}
	if tot := r.finish(); tot["submits"] != 2 || tot["accepted"] != 1 || tot["no_reply"] != 1 || tot["rejected"] != 0 {
		t.Error(tot)
	}
	// an id reused after the old request timed out is recorded as no_reply once, not twice
	got = nil
	r = newRelayRecorder(c)
	sub(5, t0)
	sub(5, t0.Add(shareReplyTimeout+time.Second))
	if tot := r.finish(); len(got) != 2 || tot["submits"] != 2 || tot["no_reply"] != 2 {
		t.Errorf("%+v %v", got, tot)
	}
}

// --stratum-configure: mining.configure goes out before mining.subscribe, and the reply is recorded.
func TestDirectModeSendsConfigureFirst(t *testing.T) {
	params, _ := pyLoads([]byte(`[["version-rolling"], {"version-rolling.mask": "1fffe000", "version-rolling.min-bit-count": 2}]`))
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), func(cfg *StratumConfig) { cfg.Configure = &params })
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	req, raw := f.readReq(t)
	if m, _ := req.get("method"); m.s != "mining.configure" ||
		!strings.Contains(raw, `"params": [["version-rolling"], {"version-rolling.mask": "1fffe000", "version-rolling.min-bit-count": 2}]`) {
		t.Fatalf("first request %q", raw)
	}
	f.send(t, fmt.Sprintf(`{"id": %s, "result": {"version-rolling": true, "version-rolling.mask": "1fffe000"}, "error": null}`, reqID(req))+"\n")
	f.handshake(t)
	f.send(t, notifyLine("j1"))
	nextDoc(t, docs)
	if e := nextEvent(t, events); e.Kind != "configure" || e.Detail["by"] != "collector" || e.Detail["replied"] != true ||
		e.Detail["result"] != `{"version-rolling": true, "version-rolling.mask": "1fffe000"}` {
		t.Errorf("configure event %+v", e)
	}
}

// A pool that never answers mining.configure: recorded as no reply, and the handshake continues on the same
// connection.
func TestDirectModeConfigureWithoutReplyContinues(t *testing.T) {
	params, _ := pyLoads([]byte(`[["version-rolling"], {}]`))
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), func(cfg *StratumConfig) {
		cfg.Configure = &params
		cfg.HandshakeTimeout = 300 * time.Millisecond
	})
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	f.readReq(t) // the configure, never answered
	if e := nextEvent(t, events); e.Kind != "configure" || e.Detail["replied"] != false {
		t.Fatalf("configure event %+v", e)
	}
	f.handshake(t)
	f.send(t, notifyLine("j1"))
	if d := nextDoc(t, docs); d.Params[0].s != "j1" {
		t.Error(d.Params[0].s)
	}
	if n := pool.count(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
}

// Without --stratum-configure nothing but subscribe goes first (the default is unchanged).
func TestDirectModeWithoutConfigureSubscribesFirst(t *testing.T) {
	pool := newFakePool(t)
	c, _, _, _ := testCollector(t, poolURL(pool), nil)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	f := pool.accept(t)
	if req, _ := f.readReq(t); func() string { m, _ := req.get("method"); return m.s }() != "mining.subscribe" {
		t.Error("first request is not mining.subscribe")
	}
}

func dialRelay(t *testing.T, addr string) net.Conn {
	t.Helper()
	var conn net.Conn
	var err error
	for i := 0; i < 50; i++ {
		if conn, err = net.Dial("tcp", addr); err == nil {
			t.Cleanup(func() { conn.Close() })
			return conn
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("dial relay %s: %v", addr, err)
	return nil
}

// #360: a fake miner that completes handshake and then stops reading and writing without closing must be timed out
// within RelayMinerTimeout even while the pool keeps sending mining.notify, so the next miner is accepted and served.
func TestRelayDeadMinerTimesOutAndServesNextMiner(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), func(cfg *StratumConfig) {
		cfg.ReadTimeout = 5 * time.Second
		cfg.RelayMinerTimeout = 250 * time.Millisecond
	})
	events := make(chan IngestEvent, 32)
	c.Event = func(e IngestEvent) { events <- e }
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()

	// Miner 1 connects, sends mining.subscribe, receives initial notify, then goes completely silent without closing.
	miner1 := dialRelay(t, addr)
	m1r := bufio.NewReader(miner1)
	f1 := pool.accept(t)
	sub1 := `{"id": 1, "method": "mining.subscribe", "params": ["dead-miner/1.0"]}` + "\n"
	if _, err := io.WriteString(miner1, sub1); err != nil {
		t.Fatal(err)
	}
	if _, raw := f1.readReq(t); raw != sub1 {
		t.Fatalf("pool got %q, want %q", raw, sub1)
	}
	f1.send(t, subResult("1")+notifyLine("m1-initial"))
	_ = miner1.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := m1r.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	if _, err := m1r.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	if d := nextDoc(t, docs); d.Params[pJobID].s != "m1-initial" {
		t.Fatalf("got %s", d.Params[pJobID].s)
	}

	// Keep the pool side active (just like a live pool sending jobs to a dead miner).
	poolDone := make(chan struct{})
	go func() {
		defer close(poolDone)
		for i := 0; i < 20; i++ {
			if _, err := io.WriteString(f1, notifyLine(fmt.Sprintf("m1-tick-%d", i))); err != nil {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
	}()

	// Miner 2 connects while miner 1 is still wedged; it should be served once miner 1 hits RelayMinerTimeout.
	silentSince := time.Now()
	time.Sleep(40 * time.Millisecond)
	miner2 := dialRelay(t, addr)
	sub2 := `{"id": 2, "method": "mining.subscribe", "params": ["fresh-miner/1.0"]}` + "\n"
	if _, err := io.WriteString(miner2, sub2); err != nil {
		t.Fatal(err)
	}

	f2 := pool.accept(t)
	if el := time.Since(silentSince); el > 2*time.Second {
		t.Errorf("dead miner blocked next miner for %v (want ~250ms)", el)
	}
	if _, raw := f2.readReq(t); raw != sub2 {
		t.Fatalf("pool 2 got %q, want %q", raw, sub2)
	}
	f2.send(t, subResult("2")+notifyLine("m2-job"))
	m2r := bufio.NewReader(miner2)
	_ = miner2.SetReadDeadline(time.Now().Add(2 * time.Second))
	l, err := m2r.ReadString('\n')
	if err != nil || !strings.Contains(l, `"abcd1234"`) {
		t.Fatalf("miner 2 subscribe reply %q (%v)", l, err)
	}
	l, err = m2r.ReadString('\n')
	if err != nil || !strings.Contains(l, `"m2-job"`) {
		t.Fatalf("miner 2 notify %q (%v)", l, err)
	}
	// Drain any notifications emitted during miner 1's silent period until we see m2-job.
	foundM2 := false
	deadline := time.After(3 * time.Second)
	for !foundM2 {
		select {
		case d := <-docs:
			if d.Params[pJobID].s == "m2-job" {
				foundM2 = true
			}
		case <-deadline:
			t.Fatal("never collected m2-job from second miner session")
		}
	}

	// Session 1 should have ended with end_cause=error and a client timeout.
	e := nextEvent(t, events)
	if e.Kind != "session" || e.Detail["end_cause"] != "error" || !strings.Contains(fmt.Sprint(e.Detail["end"]), "client:") {
		t.Errorf("session 1 event = %+v", e)
	}
	// Wait for the pool 1 writer goroutine to observe closure.
	<-poolDone
}

// #360: an active miner that keeps sending periodic shares stays connected across multiple RelayMinerTimeout intervals,
// and pool->miner traffic stays transparent.
func TestRelayActiveMinerStaysConnectedAcrossMultipleTimeouts(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), func(cfg *StratumConfig) {
		cfg.ReadTimeout = 5 * time.Second
		cfg.RelayMinerTimeout = 180 * time.Millisecond
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()

	miner := dialRelay(t, addr)
	mr := bufio.NewReader(miner)
	f := pool.accept(t)
	sub := `{"id": 1, "method": "mining.subscribe", "params": ["active/1.0"]}` + "\n"
	_, _ = io.WriteString(miner, sub)
	if _, raw := f.readReq(t); raw != sub {
		t.Fatalf("subscribe got %q", raw)
	}
	f.send(t, subResult("1"))
	_ = miner.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := mr.ReadString('\n'); err != nil {
		t.Fatal(err)
	}

	// 8 shares spaced 60ms apart = 480ms (> 2.5x RelayMinerTimeout): must stay on the single pool connection.
	for i := 0; i < 8; i++ {
		time.Sleep(60 * time.Millisecond)
		job := fmt.Sprintf("active-%d", i)
		share := fmt.Sprintf(`{"id": %d, "method": "mining.submit", "params": ["w", "%s", "00", "00", "00"]}`+"\n", 10+i, job)
		if _, err := io.WriteString(miner, share); err != nil {
			t.Fatalf("share %d write: %v", i, err)
		}
		if _, raw := f.readReq(t); raw != share {
			t.Fatalf("share %d pool got %q, want %q", i, raw, share)
		}
		ack := fmt.Sprintf(`{"id": %d, "result": true, "error": null}`+"\n", 10+i)
		notify := notifyLine(job)
		f.send(t, ack+notify)
		_ = miner.SetReadDeadline(time.Now().Add(2 * time.Second))
		gotAck, err := mr.ReadString('\n')
		if err != nil || gotAck != ack {
			t.Fatalf("share %d miner ack %q (%v), want %q", i, gotAck, err, ack)
		}
		gotNotify, err := mr.ReadString('\n')
		if err != nil || gotNotify != notify {
			t.Fatalf("share %d miner notify %q (%v), want %q", i, gotNotify, err, notify)
		}
		if d := nextDoc(t, docs); d.Params[pJobID].s != job {
			t.Fatalf("doc %d: got %s, want %s", i, d.Params[pJobID].s, job)
		}
	}
	if n := pool.count(); n != 1 {
		t.Errorf("pool connections = %d, want 1 (active miner should not time out)", n)
	}
}

// #360: RelayMinerTimeout == 0 disables the miner read deadline.
func TestRelayMinerTimeoutZeroDisablesReadDeadline(t *testing.T) {
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), func(cfg *StratumConfig) {
		cfg.ReadTimeout = 5 * time.Second
		cfg.RelayMinerTimeout = 0
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { _ = c.RunRelay(ctx, addr) }()

	miner := dialRelay(t, addr)
	mr := bufio.NewReader(miner)
	f := pool.accept(t)
	f.send(t, notifyLine("quiet-1"))
	_ = miner.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := mr.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	if d := nextDoc(t, docs); d.Params[pJobID].s != "quiet-1" {
		t.Fatal(d.Params[pJobID].s)
	}
	time.Sleep(250 * time.Millisecond)
	share := `{"id": 5, "method": "mining.submit", "params": ["w", "quiet-1", "00", "00", "00"]}` + "\n"
	if _, err := io.WriteString(miner, share); err != nil {
		t.Fatal(err)
	}
	if _, raw := f.readReq(t); raw != share {
		t.Fatalf("pool got %q, want %q", raw, share)
	}
	if n := pool.count(); n != 1 {
		t.Errorf("pool connections = %d, want 1", n)
	}
}
