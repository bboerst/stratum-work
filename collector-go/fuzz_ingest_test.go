package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"net"
	"strings"
	"testing"
	"time"
)

// FuzzIngest drives one received line through everything a pool's bytes reach before storage (#105): JSON decode
// with the pool limits, mining.notify extraction, document (BIP34 height), the Postgres row, the RabbitMQ JSON, and
// the quarantine for whatever is rejected on the way. Any panic or fatal error here is a pool-triggerable crash.
//
//	go test -run '^$' -fuzz FuzzIngest -fuzztime 5m .
func FuzzIngest(f *testing.F) {
	notify := `{"id": null, "method": "mining.notify", "params": ["job1", "` + strings.Repeat("11", 32) + `", ` +
		`"01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff2003a0bb0e", ` +
		`"ffffffff0100f2052a01000000", ["` + strings.Repeat("22", 32) + `"], "20000000", "17034219", "6745a1b2", true]}`
	for _, s := range []string{notify, `{"method":"mining.notify","params":[]}`, `[[[[`, `{"a":`, `"\ud800"`, `1e999`} {
		f.Add([]byte(s))
	}
	en1, en2 := pyString("abcd1234"), pyIntOf(8)
	f.Fuzz(func(t *testing.T, b []byte) {
		q := quarantine{b: defaultQuarantineBudget}
		now := time.Unix(1_700_000_000, 0)
		msg, err := pyLoadsWith(b, poolLimits)
		if err != nil {
			_, _ = q.admit(Rejection{TsNs: now.UnixNano(), Stage: "json", Reason: err.Error(), Raw: b}, now)
			return
		}
		params, ok := notifyParams(msg)
		if !ok {
			_, _ = q.admit(Rejection{TsNs: now.UnixNano(), Stage: "notify", Raw: pyDumps(msg)}, now)
			return
		}
		d := newDocument(params, "fuzz", en1, en2, 1_700_000_000_000_000_000, nil)
		_ = d.JSON()
		if row, err := toRow(d, 1); err == nil {
			_ = row.values()
		} else {
			raw := pyDumps(pyValue{kind: pyList, items: d.Params[:]})
			rows, _ := q.admit(Rejection{TsNs: d.TsNs, Stage: "row", Reason: err.Error(), Raw: raw}, now)
			for _, r := range rows {
				_ = r.values(1)
			}
		}
	})
}

// FuzzSession feeds a sequence of pool lines (split on newlines) through the read loop's per-line path (decode, then
// a resolved probe response to checkResubscribe or anything else to process), with burst detection on. State a pool
// controls must stay consistent whatever it sends:
//
//   - no panic;
//
//   - the extranonce values in force change only to values mining.set_extranonce validation accepts, and a
//     re-subscribe response never changes them;
//
//   - every emitted document's height is what parseBIP34Height gives for its coinbase1 (0 when it can't), its row
//     conversion and RabbitMQ JSON don't panic;
//
//   - every ingest event's detail marshals to JSON that jsonb accepts (no \u0000), or one bad event would fail the
//     whole events batch.
//
//     go test -run '^$' -fuzz FuzzSession -fuzztime 5m .
func FuzzSession(f *testing.F) {
	for _, s := range []string{
		strings.TrimSuffix(notifyLine("a"), "\n"),
		`{"id": null, "method": "mining.set_extranonce", "params": ["deadbeef", 4]}` + "\n" + notifyLine("b"),
		`{"id": null, "method": "mining.set_extranonce", "params": ["zz", 4]}`,
		`{"id": null, "method": "mining.set_extranonce", "params": ["00", 99999999999999999999]}`,
		`{"id": null, "method": "mining.set_extranonce", "params": ["\u0000", "\ud800"]}`,
		`{"id": 7, "result": [[["mining.notify", "x"]], "abcd1234", 8], "error": null}`,
		`{"id": 7, "result": [[], "\u0000\ud800", NaN], "error": null}` + "\n" + `{"id": 8, "result": [1, 2]}`,
		`{"id": null, "method": "mining.set_difficulty", "params": [1e999]}`,
		`{"id": null, "method": "client.show_message", "params": ["hi"]}`,
		`{"method": 5}` + "\n" + `{"method": "mining.notify", "params": [1, ["x"], 2, 3, {"a": 1}, -1, 1.5, "ffffffffff", "x"]}`,
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		var docs []*Document
		c, err := NewCollector(StratumConfig{URL: "stratum+tcp://127.0.0.1:3333", PoolName: "fuzz"}, quietLog, &Metrics{},
			func(d *Document) { docs = append(docs, d) })
		if err != nil {
			t.Fatal(err)
		}
		c.Bursts = NewBurstDetector(BurstConfig{Threshold: 2, Gap: time.Second, MaxSegment: time.Minute})
		var events []IngestEvent
		c.Event = func(e IngestEvent) { events = append(events, e) }
		c.Reject = func(Rejection) {}
		ts := int64(1_700_000_000_000_000_000)
		for _, raw := range bytes.Split(b, []byte("\n")) {
			if len(raw) == 0 {
				continue
			}
			ts += 300_000_000
			l := line{b: raw, ts: ts, app: ts, mono: ts}
			msg, ok := c.decode(l)
			if !ok {
				continue
			}
			en1, en2 := c.extranonce1, c.extranonce2
			if id, _ := msg.get("id"); id.kind != pyNull && id.kind != pyFalse && msg.kind == pyDict {
				c.checkResubscribe(msg, l)
				if !sameExtranonce(en1, en2, c.extranonce1, c.extranonce2) {
					t.Fatalf("a re-subscribe response changed the extranonce in force: %s", raw)
				}
			} else {
				c.process(msg, l)
			}
			if !sameExtranonce(en1, en2, c.extranonce1, c.extranonce2) {
				// Stated independently of checkSetExtranonce: hex extranonce1 of at most 32 bytes, an integer
				// extranonce2_size in 0..32.
				b, err := pyFromHex(c.extranonce1)
				n, err2 := pyIntOfValue(c.extranonce2)
				if err != nil || err2 != nil || len(b) > maxExtranonceBytes || !n.IsInt64() || n.Int64() < 0 ||
					n.Int64() > maxExtranonceBytes {
					t.Fatalf("extranonce changed to unusable values %s %s: %s", pyDumps(c.extranonce1), pyDumps(c.extranonce2), raw)
				}
			}
		}
		for _, d := range docs {
			want := int64(0)
			if d.Params[pCoinbase1].kind == pyStr {
				if h, ok := parseBIP34Height(d.Params[pCoinbase1].s); ok {
					want = h
				}
			}
			if d.Height != want {
				t.Fatalf("document height %d, coinbase1 says %d", d.Height, want)
			}
			_ = d.JSON()
			if row, err := toRow(d, 1); err == nil {
				_ = row.values()
			}
		}
		for _, e := range events {
			j, err := json.Marshal(e.Detail)
			if err != nil {
				t.Fatalf("event %s detail doesn't marshal: %v", e.Kind, err)
			}
			if hasNUL(j) {
				t.Fatalf("event %s detail has a NUL jsonb refuses: %s", e.Kind, j)
			}
		}
	})
}

// hasNUL reports whether JSON text holds a string (key or value) containing U+0000, which jsonb refuses.
func hasNUL(j []byte) bool {
	var v any
	if json.Unmarshal(j, &v) != nil {
		return true
	}
	var walk func(any) bool
	walk = func(v any) bool {
		switch x := v.(type) {
		case string:
			return strings.ContainsRune(x, 0)
		case []any:
			for _, e := range x {
				if walk(e) {
					return true
				}
			}
		case map[string]any:
			for k, e := range x {
				if strings.ContainsRune(k, 0) || walk(e) {
					return true
				}
			}
		}
		return false
	}
	return walk(v)
}

// FuzzBIP34Height: parseBIP34Height never panics on any coinbase1 text and never returns a negative height; and a
// coinbase1 built around any height pushed the way BIP34 does (minimal CScriptNum, or OP_1..OP_16), with or without
// the segwit marker and with any bytes after the push, parses back to exactly that height (and the same push with the
// sign bit set doesn't parse).
//
//	go test -run '^$' -fuzz FuzzBIP34Height -fuzztime 5m .
func FuzzBIP34Height(f *testing.F) {
	f.Add(prefix+"560393e20e194d696e6564206279", uint64(975507), false, []byte("Mined by"), uint8(0))
	f.Add("02000000"+"0001"+"01"+strings.Repeat("00", 32)+"ffffffff"+"0151", uint64(16), true, []byte{}, uint8(3))
	f.Add("zz", uint64(0x7fffffffffffffff), false, []byte{0xff}, uint8(255))
	f.Add(prefix+"fd0100"+"08ffffffffffffff7f", uint64(128), false, []byte{0x80}, uint8(1))
	f.Fuzz(func(t *testing.T, text string, height uint64, segwit bool, tail []byte, extra uint8) {
		if h, ok := parseBIP34Height(text); ok && h < 0 {
			t.Fatalf("negative height %d from %q", h, text)
		}
		h := int64(height & math.MaxInt64)
		if h == 0 {
			return // OP_0 is no height
		}
		var script []byte
		if h <= 16 && height&1 == 0 { // both encodings parse; the fuzzer picks
			script = []byte{byte(0x50 + h)}
		} else {
			var push []byte
			for v := h; v > 0; v >>= 8 {
				push = append(push, byte(v))
			}
			if push[len(push)-1]&0x80 != 0 {
				push = append(push, 0) // sign byte: keep it positive
			}
			if len(push) > 8 {
				return // more than the 8-byte pushes BIP34 heights could ever need
			}
			if extra&1 == 1 {
				h = -1 // the same number negated (sign bit set) is never a height
				push[len(push)-1] |= 0x80
			}
			script = append([]byte{byte(len(push))}, push...)
		}
		cb := []byte{2, 0, 0, 0}
		if segwit {
			cb = append(cb, 0, 1)
		}
		cb = append(cb, 1)
		cb = append(cb, nullPrevout...)
		n := len(script) + int(extra)
		if n < 0xfd {
			cb = append(cb, byte(n))
		} else {
			cb = append(cb, 0xfd, byte(n), byte(n>>8))
		}
		cb = append(append(cb, script...), tail...)
		got, ok := parseBIP34Height(hex.EncodeToString(cb))
		if h < 0 {
			if ok {
				t.Fatalf("negative push in %x parsed as height %d", cb, got)
			}
			return
		}
		if !ok || got != h {
			t.Fatalf("height %d in %x: got %d %v", h, cb, got, ok)
		}
	})
}

// FuzzPyJSONRoundTrip: whatever the pool decoder accepts, its json.dumps form decodes again under the same limits to
// the same value (pyDumps of it is a fixed point), so the RabbitMQ message and the quarantine's Raw re-read as what
// was received.
//
//	go test -run '^$' -fuzz FuzzPyJSONRoundTrip -fuzztime 5m .
func FuzzPyJSONRoundTrip(f *testing.F) {
	for _, s := range []string{strings.TrimSuffix(notifyLine("a"), "\n"), `{"a": 1, "a": [2.5, -0.0, 1e999, -1E-400]}`,
		`"𐀀\u0000\ud800"`, `[NaN, Infinity, -Infinity, 123456789012345678901234567890]`, "\xef\xbb\xbf {} ",
		`{"é": " ", "k": [true, false, null]}`, `0.1`, `1e22`, `5e-324`} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		v, err := pyLoadsWith(b, poolLimits)
		if err != nil {
			return
		}
		d1 := pyDumps(v)
		v2, err := pyLoadsWith(d1, poolLimits)
		if err != nil {
			t.Fatalf("dumps output %q doesn't decode: %v", d1, err)
		}
		if d2 := pyDumps(v2); !bytes.Equal(d1, d2) {
			t.Fatalf("not a fixed point:\n%q\n%q", d1, d2)
		}
	})
}

// chunkConn serves data in the chunk sizes the fuzzer picks, then EOF.
type chunkConn struct {
	net.Conn
	data  []byte
	sizes []byte
}

func (c *chunkConn) SetReadDeadline(time.Time) error { return nil }
func (c *chunkConn) Read(p []byte) (int, error) {
	if len(c.data) == 0 {
		return 0, io.EOF
	}
	n := len(c.data)
	if len(c.sizes) > 0 {
		n = int(c.sizes[0]) + 1
		c.sizes = c.sizes[1:]
	}
	n = min(n, len(c.data), len(p))
	copy(p, c.data[:n])
	c.data = c.data[n:]
	return n, nil
}

// FuzzLineReader: however a pool's bytes are split across reads, the line reader returns exactly the non-empty
// newline-terminated lines, in order, and then the read error; an unterminated tail is never returned as a line.
//
//	go test -run '^$' -fuzz FuzzLineReader -fuzztime 5m .
func FuzzLineReader(f *testing.F) {
	f.Add([]byte(notifyLine("a")+"\n\n"+notifyLine("b")+"partial"), []byte{0, 4, 200, 1})
	f.Add([]byte("\n\n\n"), []byte{})
	f.Add([]byte("x"), []byte{0})
	f.Fuzz(func(t *testing.T, data, sizes []byte) {
		var want [][]byte
		parts := bytes.Split(data, []byte("\n"))
		for _, p := range parts[:len(parts)-1] {
			if len(p) > 0 {
				want = append(want, p)
			}
		}
		r := newLineReader(&chunkConn{data: append([]byte(nil), data...), sizes: sizes})
		for i := 0; ; i++ {
			l, err := r.next(time.Time{})
			if err != nil {
				if err != io.EOF {
					t.Fatalf("error %v", err)
				}
				if i != len(want) {
					t.Fatalf("got %d lines, want %d", i, len(want))
				}
				return
			}
			if i >= len(want) || !bytes.Equal(l.b, want[i]) {
				t.Fatalf("line %d: %q", i, l.b)
			}
		}
	})
}
