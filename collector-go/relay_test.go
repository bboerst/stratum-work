package main

import (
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
