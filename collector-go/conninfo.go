package main

import (
	"context"
	"net"
	"time"
)

// TCP connection facts (kind "tcp" in ingest_events): what the kernel knows about a direct pool connection, so
// connections can be compared across pools (path MTU, the pool's TCP options and window scale, retransmissions,
// RTT and its variance, the send/receive windows, ...). Recorded right after the TCP connect ("connect", with the
// addresses, the connect time and the pool's DNS answer), every TCPInfoEvery ("sample") and just before the
// connection is closed ("end"). Off when TCPInfoEvery is 0, and never through a SOCKS proxy: there the kernel's
// socket is to the proxy, not the pool. started_at is the connection's connect time (the session record's
// started_at), ended_at the time of the snapshot.

func (c *Collector) tcpInfoOn() bool { return c.cfg.TCPInfoEvery > 0 && !c.cfg.UseProxy }

// tcpEvent records one snapshot of conn taken now.
func (c *Collector) tcpEvent(conn net.Conn, connected time.Time, phase string, extra map[string]any) {
	c.emitTCP(tcpInfoFields(conn), connected, time.Now(), phase, extra)
}

// emitTCP records a snapshot taken at `at`; nothing when the kernel gave no TCP_INFO (closed socket, not TCP, not
// Linux).
func (c *Collector) emitTCP(info map[string]any, connected, at time.Time, phase string, extra map[string]any) {
	if info == nil {
		return
	}
	detail := map[string]any{"phase": phase, "tcp_info": info}
	for k, v := range extra {
		detail[k] = v
	}
	c.event(IngestEvent{Kind: "tcp", Start: connected, End: at, Detail: detail})
}

// connectFacts: the addresses of a new connection, how long the TCP connect took, and what the pool's host name
// resolves to now (all its addresses, and the canonical name), to see which of them this connection got.
func (c *Collector) connectFacts(ctx context.Context, conn net.Conn, connectDur time.Duration) map[string]any {
	m := map[string]any{
		"remote_addr": conn.RemoteAddr().String(),
		"local_addr":  conn.LocalAddr().String(),
		"connect_ms":  float64(connectDur.Microseconds()) / 1000,
	}
	if net.ParseIP(c.host) != nil {
		return m
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	dns := map[string]any{}
	if addrs, err := net.DefaultResolver.LookupIPAddr(ctx, c.host); err == nil {
		list := make([]string, len(addrs))
		for i, a := range addrs {
			list[i] = a.String()
		}
		dns["addrs"] = list
	} else {
		dns["error"] = truncate(err.Error(), 200)
	}
	if cname, err := net.DefaultResolver.LookupCNAME(ctx, c.host); err == nil {
		dns["cname"] = cname
	}
	m["dns"] = dns
	return m
}
