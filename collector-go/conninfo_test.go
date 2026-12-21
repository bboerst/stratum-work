package main

import (
	"context"
	"net"
	"runtime"
	"testing"
	"time"
)

// With TCPInfoEvery set, a direct connection is recorded as "tcp" snapshots: one at connect (addresses, connect
// time), periodic samples, and one as it ends, all keyed by the connection's connect time.
func TestTCPSnapshotsAtConnectSampleAndEnd(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("TCP_INFO is Linux-only")
	}
	pool := newFakePool(t)
	c, docs, _, _ := testCollector(t, poolURL(pool), nil)
	c.cfg.TCPInfoEvery = 200 * time.Millisecond
	got := make(chan IngestEvent, 64)
	c.Event = func(e IngestEvent) { got <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	f := pool.accept(t)
	f.handshake(t)
	f.send(t, notifyLine("j1"))
	nextDoc(t, docs)
	phases := map[string]IngestEvent{}
	for len(phases) < 2 {
		e := nextEvent(t, got)
		if e.Kind == "tcp" {
			phases[e.Detail["phase"].(string)] = e
		}
	}
	f.Close()
	for phases["end"].Kind == "" {
		if e := nextEvent(t, got); e.Kind == "tcp" {
			phases[e.Detail["phase"].(string)] = e
		}
	}
	conn, sample, end := phases["connect"], phases["sample"], phases["end"]
	if conn.Kind == "" || sample.Kind == "" {
		t.Fatalf("phases: %v", phases)
	}
	if conn.Start != sample.Start || conn.Start != end.Start || end.End.Before(conn.End) {
		t.Errorf("snapshots not keyed by one connect time: %v %v %v", conn.Start, sample.Start, end.Start)
	}
	if conn.Detail["remote_addr"] != f.Conn.LocalAddr().String() {
		t.Errorf("remote_addr %v, want %v", conn.Detail["remote_addr"], f.Conn.LocalAddr())
	}
	if _, ok := conn.Detail["connect_ms"].(float64); !ok {
		t.Errorf("connect_ms missing: %v", conn.Detail)
	}
	info := conn.Detail["tcp_info"].(map[string]any)
	if info["state"] != uint8(1) || info["rtt"] == nil || info["pmtu"] == nil || info["snd_wscale"] == nil {
		t.Errorf("tcp_info at connect: %v", info)
	}
	if end.Detail["end"] == "" || end.Detail["end"] == "shutdown" {
		t.Errorf("end = %v, want the read error", end.Detail["end"])
	}
}

// Through a SOCKS proxy the kernel's socket is to the proxy, so nothing is recorded.
func TestNoTCPSnapshotsThroughAProxy(t *testing.T) {
	c := &Collector{cfg: StratumConfig{TCPInfoEvery: time.Second, UseProxy: true}}
	if c.tcpInfoOn() {
		t.Fatal("tcp snapshots on through a proxy")
	}
	c.cfg.UseProxy, c.cfg.TCPInfoEvery = false, 0
	if c.tcpInfoOn() {
		t.Fatal("tcp snapshots on by default")
	}
}

// tcpInfoFields on a live loopback connection: fields the kernel fills, the bit fields decoded.
func TestTCPInfoFieldsOnLoopback(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("TCP_INFO is Linux-only")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		if s, err := ln.Accept(); err == nil {
			defer s.Close()
			time.Sleep(time.Second)
		}
	}()
	cl, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	m := tcpInfoFields(cl)
	if m == nil || m["state"] != uint8(1) || m["len"].(int) < 104 {
		t.Fatalf("tcp_info: %v", m)
	}
	// Linux loopback negotiates window scaling (both sides announce a scale) and timestamps.
	if m["snd_wscale"].(uint8) == 0 || m["rcv_wscale"].(uint8) == 0 || m["options"].(uint8)&1 == 0 {
		t.Errorf("options/wscale not decoded: options=%v snd_wscale=%v rcv_wscale=%v", m["options"], m["snd_wscale"], m["rcv_wscale"])
	}
	if _, ok := m["_"]; ok {
		t.Error("padding exported")
	}
	if tcpInfoFields(&net.UDPConn{}) != nil {
		t.Error("non-TCP conn gave tcp_info")
	}
}
