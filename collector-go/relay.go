package main

import (
	"context"
	"errors"
	"io"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// What a miner does through a relay session (--enable-stratum-client), recorded in ingest_events:
//   share      : each mining.submit from the miner and the pool's reply (accepted, rejected with its error, or none)
//   difficulty : each mining.set_difficulty from the pool
//   configure  : the miner's mining.configure and the pool's reply
// and, in the session record, why the session ended and the share totals (to reconcile the share rows with).
// Only the job id and times of a submit are stored, never the worker name or anything from mining.authorize.

// shareReplyTimeout: a submit with no reply after this long is recorded as no_reply.
const shareReplyTimeout = 60 * time.Second

// detailCap bounds the JSON text of a request's params or a reply's result kept in an event's detail.
const detailCap = 2000

type relayRequest struct {
	method string
	at     time.Time
	jobID  any // submits
	params any // configure
}

// relayRecorder is one relay session's request/reply bookkeeping. The miner reader registers requests and the pool
// reader resolves them, so it is locked.
type relayRecorder struct {
	c       *Collector
	mu      sync.Mutex
	pending map[string]relayRequest // by the miner's request id
	totals  map[string]int          // submits, accepted, rejected, no_reply
}

func newRelayRecorder(c *Collector) *relayRecorder {
	return &relayRecorder{c: c, pending: map[string]relayRequest{},
		totals: map[string]int{"submits": 0, "accepted": 0, "rejected": 0, "no_reply": 0}}
}

// fromMiner records a mining.submit or mining.configure line from the miner (before it is forwarded, so the reply
// can't arrive first). Other lines, and lines that don't parse, are ignored: they are forwarded as they are.
func (r *relayRecorder) fromMiner(l line) {
	msg, err := pyLoadsWith(l.b, poolLimits)
	if err != nil {
		return
	}
	m, _ := msg.get("method")
	if m.kind != pyStr || (m.s != "mining.submit" && m.s != "mining.configure") {
		return
	}
	idv, _ := msg.get("id")
	key, ok := relayIDKey(idv)
	if !ok {
		return
	}
	p, _ := msg.get("params")
	req := relayRequest{method: m.s, at: time.Unix(0, l.ts)}
	if m.s == "mining.submit" {
		if p.kind == pyList && len(p.items) > 1 {
			req.jobID = eventValue(p.items[1]) // params[0] is the worker name: not stored
		}
	} else {
		req.params = eventValueCap(p, detailCap)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if m.s == "mining.submit" {
		r.totals["submits"]++
	}
	if old, ok := r.pending[key]; ok { // the miner reused an id: a reply can't be told apart any more
		r.noReplyLocked(old)
		delete(r.pending, key)
	}
	for k, q := range r.pending {
		if req.at.Sub(q.at) > shareReplyTimeout {
			r.noReplyLocked(q)
			delete(r.pending, k)
		}
	}
	r.pending[key] = req
}

// fromPool records a pool message: a reply to a pending submit or configure, or a mining.set_difficulty.
func (r *relayRecorder) fromPool(msg pyValue, l line) {
	at := time.Unix(0, l.ts)
	if m, _ := msg.get("method"); m.kind == pyStr {
		if m.s == "mining.set_difficulty" {
			var v pyValue
			if p, _ := msg.get("params"); p.kind == pyList && len(p.items) > 0 {
				v = p.items[0]
			}
			r.c.event(IngestEvent{Kind: "difficulty", Start: at, End: at, Detail: map[string]any{"difficulty": eventValue(v)}})
		}
		return
	}
	idv, ok := msg.get("id")
	if !ok {
		return
	}
	key, ok := relayIDKey(idv)
	if !ok {
		return
	}
	r.mu.Lock()
	req, ok := r.pending[key]
	if ok {
		delete(r.pending, key)
	}
	r.mu.Unlock()
	if !ok {
		return
	}
	res, _ := msg.get("result")
	e, _ := msg.get("error")
	end := laterOf(req.at, at)
	if req.method == "mining.configure" {
		r.c.event(configureEvent("miner", req.at, end, req.params, true, res, e))
		return
	}
	result := "rejected"
	if res.kind == pyTrue && !e.truthy() {
		result = "accepted"
	}
	d := map[string]any{"job_id": req.jobID, "result": result}
	if result == "rejected" {
		d["error"] = eventValueCap(e, detailCap)
	}
	r.mu.Lock()
	r.totals[result]++
	r.mu.Unlock()
	r.c.event(IngestEvent{Kind: "share", Start: req.at, End: end, Detail: d})
}

// noReplyLocked records a request that got no reply.
func (r *relayRecorder) noReplyLocked(q relayRequest) {
	if q.method == "mining.configure" {
		r.c.event(configureEvent("miner", q.at, q.at, q.params, false, pyValue{}, pyValue{}))
		return
	}
	r.totals["no_reply"]++
	r.c.event(IngestEvent{Kind: "share", Start: q.at, End: q.at, Detail: map[string]any{"job_id": q.jobID, "result": "no_reply"}})
}

// finish records what is still pending as no_reply and returns the session's share totals.
func (r *relayRecorder) finish() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, q := range r.pending {
		r.noReplyLocked(q)
		delete(r.pending, k)
	}
	out := make(map[string]int, len(r.totals))
	for k, v := range r.totals {
		out[k] = v
	}
	return out
}

// configureEvent is the record of one mining.configure: who sent it, its params, and the pool's reply (if any).
func configureEvent(by string, sent, replied time.Time, params any, gotReply bool, res, e pyValue) IngestEvent {
	d := map[string]any{"by": by, "params": params, "replied": gotReply, "result": nil, "error": nil}
	if gotReply {
		d["result"], d["error"] = eventValueCap(res, detailCap), eventValueCap(e, detailCap)
	}
	return IngestEvent{Kind: "configure", Start: sent, End: laterOf(sent, replied), Detail: d}
}

// laterOf keeps ended_at >= started_at (a CHECK in ingest_events) when the two come from different sockets' clocks.
func laterOf(start, end time.Time) time.Time {
	if end.Before(start) {
		return start
	}
	return end
}

// relayErr is the error that ended a relay session, with the side whose connection it came from.
type relayErr struct {
	side string // "miner" or "pool"
	err  error
}

func (e *relayErr) Error() string { return e.err.Error() }
func (e *relayErr) Unwrap() error { return e.err }

// relayEndCause classifies why a relay session ended: shutdown, the miner or the pool closing its connection, or an
// error (a timeout, a full relay queue, an over-long line, ...).
func relayEndCause(ctx context.Context, err error) string {
	if ctx.Err() != nil {
		return "shutdown"
	}
	var re *relayErr
	if !errors.As(err, &re) {
		return "error"
	}
	if errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) {
		return re.side + "_closed"
	}
	return "error"
}

// relayIDKey matches a reply to its request: numeric ids by value (as the latency tracker does), string ids as
// they are. null and other ids are not matched.
func relayIDKey(v pyValue) (string, bool) {
	if v.kind == pyStr {
		return "s:" + v.s, true
	}
	if n, ok := pyIDKey(v); ok {
		return "n:" + strconv.FormatInt(n, 10), true
	}
	return "", false
}

// eventValueCap is eventValue with a larger cap for a non-scalar's JSON text.
func eventValueCap(v pyValue, n int) any {
	switch v.kind {
	case pyList, pyDict:
		return truncate(string(pyDumps(v)), n)
	}
	return eventValue(v)
}
