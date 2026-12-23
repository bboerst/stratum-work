package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/ellswift"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

func base58CheckEncode(payload []byte) string {
	h := sha256.Sum256(payload)
	h = sha256.Sum256(h[:])
	b := append(append([]byte{}, payload...), h[:4]...)
	n := new(big.Int).SetBytes(b)
	var out []byte
	for n.Sign() > 0 {
		m := new(big.Int)
		n.DivMod(n, big.NewInt(58), m)
		out = append([]byte{base58Alphabet[m.Int64()]}, out...)
	}
	for _, c := range b {
		if c != 0 {
			break
		}
		out = append([]byte{'1'}, out...)
	}
	return string(out)
}

func authorityKeyString(pub *btcec.PublicKey) string {
	return base58CheckEncode(append([]byte{1, 0}, schnorr.SerializePubKey(pub)...))
}

// fakeSV2Pool is the responder side of the handshake and framing, for tests.
type fakeSV2Pool struct {
	ln        net.Listener
	authority *btcec.PrivateKey
	validTo   uint32
}

func newFakeSV2Pool(t *testing.T) *fakeSV2Pool {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	k, _ := btcec.NewPrivateKey()
	return &fakeSV2Pool{ln: ln, authority: k, validTo: uint32(time.Now().Add(time.Hour).Unix())}
}

func (p *fakeSV2Pool) url(authority *btcec.PublicKey) string {
	if authority == nil {
		authority = p.authority.PubKey()
	}
	return "stratum2+tcp://" + p.ln.Addr().String() + "/" + authorityKeyString(authority)
}

// respond runs the responder's handshake on conn and returns a framed connection (tx = responder→initiator).
func (p *fakeSV2Pool) respond(t *testing.T, conn net.Conn) *sv2Conn {
	t.Helper()
	s := newNoiseState()
	var re [64]byte
	if _, err := io.ReadFull(conn, re[:]); err != nil {
		t.Fatal(err)
	}
	s.mixHash(re[:])
	s.encryptAndHash(nil)
	ePriv, ePub, _ := ellswift.EllswiftCreate()
	sPriv, sPub, _ := ellswift.EllswiftCreate()
	out := append([]byte{}, ePub[:]...)
	s.mixHash(ePub[:])
	ee, _ := ellswift.V2Ecdh(ePriv, re, ePub, false)
	s.mixKey(ee[:])
	out = append(out, s.encryptAndHash(sPub[:])...)
	es, _ := ellswift.V2Ecdh(sPriv, re, sPub, false)
	s.mixKey(es[:])
	var w sv2Writer
	w.u16(0)
	w.u32(uint32(time.Now().Add(-time.Hour).Unix()))
	w.u32(p.validTo)
	digest := sha256.Sum256(append(append([]byte{}, w.b.Bytes()...), schnorr.SerializePubKey(sPriv.PubKey())...))
	sig, err := schnorr.Sign(p.authority, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	w.b.Write(sig.Serialize())
	out = append(out, s.encryptAndHash(w.b.Bytes())...)
	if len(out) != sv2Act2Len {
		t.Fatalf("act 2 is %d bytes", len(out))
	}
	if _, err := conn.Write(out); err != nil {
		t.Fatal(err)
	}
	c1, c2 := s.split()
	return &sv2Conn{r: newSV2Reader(conn), tx: c2, rx: c1}
}

func (p *fakeSV2Pool) accept(t *testing.T) net.Conn {
	t.Helper()
	_ = p.ln.(*net.TCPListener).SetDeadline(time.Now().Add(5 * time.Second))
	c, err := p.ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func sv2JobMsg(channel, id uint32, minNtime *uint32, version uint32, merkle [][]byte, prefix, suffix []byte) []byte {
	var w sv2Writer
	w.u32(channel)
	w.u32(id)
	if minNtime == nil {
		w.u8(0)
	} else {
		w.u8(1)
		w.u32(*minNtime)
	}
	w.u32(version)
	w.u8(1)
	w.u8(byte(len(merkle)))
	for _, m := range merkle {
		w.b.Write(m)
	}
	w.u16(uint16(len(prefix)))
	w.b.Write(prefix)
	w.u16(uint16(len(suffix)))
	w.b.Write(suffix)
	return w.b.Bytes()
}

func sv2PrevHashMsg(channel, job uint32, prev []byte, minNtime, nbits uint32) []byte {
	var w sv2Writer
	w.u32(channel)
	w.u32(job)
	w.b.Write(prev)
	w.u32(minNtime)
	w.u32(nbits)
	return w.b.Bytes()
}

func sv2SuccessMsg(channel uint32, prefix []byte, size uint16) []byte {
	var w sv2Writer
	w.u32(1)
	w.u32(channel)
	w.b.Write(bytes.Repeat([]byte{0xff}, 32))
	w.u16(size)
	w.u8(byte(len(prefix)))
	w.b.Write(prefix)
	return w.b.Bytes()
}

// A coinbase prefix with BIP34 height 980,622 (0x0ef68e), cut before the extranonce.
var sv2TestPrefix, _ = hex.DecodeString("01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff0c038ef60e0474657374")

// Same layout with BIP34 height 980,623 (0x0ef68f).
var sv2TestPrefixNext, _ = hex.DecodeString("01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff0c038ff60e0474657374")

func TestSV2CollectsActivatedJobs(t *testing.T) {
	pool := newFakeSV2Pool(t)
	c, docs, m, _ := testCollector(t, pool.url(nil), nil)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)
	conn := pool.accept(t)
	pc := pool.respond(t, conn)
	deadline := time.Now().Add(5 * time.Second)

	f, err := pc.recv(deadline)
	if err != nil || f.typ != sv2SetupConnection {
		t.Fatalf("setup: %v %#x", err, f.typ)
	}
	if err := pc.send(sv2SetupConnectionSuccess, []byte{2, 0, 0, 0, 0, 0}); err != nil {
		t.Fatal(err)
	}
	f, err = pc.recv(deadline)
	if err != nil || f.typ != sv2OpenExtendedChannel {
		t.Fatalf("open: %v %#x", err, f.typ)
	}
	p := &sv2Parser{b: f.payload}
	p.u32()
	if u := p.str(); u != "user.1" {
		t.Errorf("channel user %q, want the userpass user without the password", u)
	}
	_ = pc.send(sv2OpenExtendedSuccess, sv2SuccessMsg(7, []byte{0xaa, 0xbb, 0xcc, 0xdd}, 4))

	// Header-order prev hash of block 980,621 and its stratum-order form as stored by the SV1 feeds.
	display, _ := hex.DecodeString("000000000000000000000ae441ef3f1aefe7c7c206d895d35531c481a0651602")
	prev := make([]byte, 32)
	for i := range display {
		prev[31-i] = display[i]
	}
	const stratumPrev = "a06516025531c48106d895d3efe7c7c241ef3f1a00000ae40000000000000000"
	merkle := [][]byte{bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)}
	suffix := []byte{0xff, 0xff, 0xff, 0xff, 0x00}

	// A non-future job before any prev hash can't be stored: quarantined, not fatal.
	nt := uint32(1797564191)
	_ = pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, 9, &nt, 0x20000000, merkle, sv2TestPrefix, suffix))
	// Future job 1, activated by SetNewPrevHash.
	_ = pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, 1, nil, 0x20000000, merkle, sv2TestPrefix, suffix))
	_ = pc.send(sv2SetNewPrevHash, sv2PrevHashMsg(7, 1, prev, 1797564191, 0x17021709))
	d := nextDoc(t, docs)
	if d.Height != 980622 {
		t.Errorf("height %d", d.Height)
	}
	if h := m.LastNotifyHeight.Load(); h != 980622 {
		t.Errorf("LastNotifyHeight after activated future job = %d, want 980622", h)
	}
	r, err := toRow(d, 1)
	if err != nil {
		t.Fatal(err)
	}
	if r.JobID != "1" || hex.EncodeToString(r.PrevHash) != stratumPrev || !r.CleanJobs || r.Ntime != 1797564191 ||
		r.Nbits != 0x17021709 || r.Version != 0x20000000 || !bytes.Equal(r.Coinbase1, sv2TestPrefix) ||
		!bytes.Equal(r.Coinbase2, suffix) || !bytes.Equal(r.MerkleBranches, append(append([]byte{}, merkle[0]...), merkle[1]...)) ||
		hex.EncodeToString(r.Extranonce1) != "aabbccdd" || r.Extranonce2Len != 4 {
		t.Errorf("activated job row: %+v", r)
	}

	// A non-future job is recorded at once, clean false, ntime its own min_ntime. Its suffix is longer than one
	// Noise chunk, to exercise multi-chunk frames.
	nt2 := uint32(1797564221)
	big := append(bytes.Repeat([]byte{0x00}, 65530), 0xff)
	_ = pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, 2, &nt2, 0x20000000, merkle, sv2TestPrefixNext, big))
	d = nextDoc(t, docs)
	r, _ = toRow(d, 1)
	if r.JobID != "2" || r.CleanJobs || r.Ntime != int64(nt2) || hex.EncodeToString(r.PrevHash) != stratumPrev || len(r.Coinbase2) != len(big) {
		t.Errorf("non-future job row: job %s clean %v ntime %d cb2 %d", r.JobID, r.CleanJobs, r.Ntime, len(r.Coinbase2))
	}
	if h := m.LastNotifyHeight.Load(); h != 980623 {
		t.Errorf("LastNotifyHeight after non-future job = %d, want 980623", h)
	}
	if m.NotifyMalformed.Load() != 1 {
		t.Errorf("quarantined %d, want 1 (the job before any prev hash)", m.NotifyMalformed.Load())
	}
	select {
	case d := <-docs:
		t.Errorf("unexpected document %s", d.Params[pJobID].s)
	default:
	}
}

func TestSV2RejectsWrongAuthority(t *testing.T) {
	pool := newFakeSV2Pool(t)
	other, _ := btcec.NewPrivateKey()
	errs := make(chan error, 1)
	go func() {
		conn, err := net.Dial("tcp", pool.ln.Addr().String())
		if err != nil {
			errs <- err
			return
		}
		defer conn.Close()
		_, _, _, err = noiseInitiate(conn, other.PubKey(), time.Now())
		errs <- err
	}()
	pool.respond(t, pool.accept(t))
	if err := <-errs; err == nil || !strings.Contains(err.Error(), "not signed by the authority") {
		t.Errorf("err %v", err)
	}
}

func TestSV2RejectsExpiredCertificate(t *testing.T) {
	pool := newFakeSV2Pool(t)
	pool.validTo = uint32(time.Now().Add(-time.Minute).Unix())
	errs := make(chan error, 1)
	go func() {
		conn, err := net.Dial("tcp", pool.ln.Addr().String())
		if err != nil {
			errs <- err
			return
		}
		defer conn.Close()
		_, _, _, err = noiseInitiate(conn, pool.authority.PubKey(), time.Now())
		errs <- err
	}()
	pool.respond(t, pool.accept(t))
	if err := <-errs; err == nil || !strings.Contains(err.Error(), "not now") {
		t.Errorf("err %v", err)
	}
}

func TestParseSV2URL(t *testing.T) {
	priv, _ := btcec.NewPrivateKey()
	published := authorityKeyString(priv.PubKey())
	h, p, k, err := parseSV2URL("stratum2+tcp://pool.example:3336/" + published)
	if err != nil || h != "pool.example" || p != 3336 || k == nil {
		t.Fatalf("%s %d %v %v", h, p, k, err)
	}
	if authorityKeyString(k) != published {
		t.Errorf("round trip %s", authorityKeyString(k))
	}
	for _, bad := range []string{
		"stratum2+tcp://pool.example:3336",
		"stratum2+tcp://pool.example/" + published,
		"stratum2+tcp://pool.example:3336/" + published[:len(published)-1] + map[bool]string{true: "y", false: "x"}[strings.HasSuffix(published, "x")],
		"stratum+tcp://pool.example:3336/" + published,
	} {
		if _, _, _, err := parseSV2URL(bad); err == nil {
			t.Errorf("%s: no error", bad)
		}
	}
	if !isSV2URL("stratum2+tcp://x:1/y") || isSV2URL("stratum+tcp://x:1") {
		t.Error("isSV2URL")
	}
}

func TestSV2ParseRejectsTruncatedJob(t *testing.T) {
	nt := uint32(1)
	b := sv2JobMsg(1, 1, &nt, 1, nil, []byte{1, 2}, []byte{3})
	if _, err := parseSV2ExtJob(b[:len(b)-1]); err == nil {
		t.Error("truncated job parsed")
	}
	if _, err := parseSV2ExtJob(append(b, 0)); err == nil {
		t.Error("trailing byte accepted")
	}
	if _, err := parseSV2PrevHash(make([]byte, 40)); err == nil {
		t.Error("short prev hash parsed")
	}
}

func TestSV2ConfigRejectsV1OnlyOptions(t *testing.T) {
	priv, _ := btcec.NewPrivateKey()
	u := "stratum2+tcp://pool.example:3336/" + authorityKeyString(priv.PubKey())
	for _, extra := range [][]string{{"--enable-stratum-client"}, {"--stratum-configure", "[]"}} {
		args := append([]string{"--url", u, "--userpass", "a.b"}, extra...)
		if _, err := parseConfig(args, io.Discard); err == nil {
			t.Errorf("%v accepted", extra)
		}
	}
	if _, err := parseConfig([]string{"--url", u, "--userpass", "a.b"}, io.Discard); err != nil {
		t.Errorf("plain sv2 config: %v", err)
	}
}

func sv2OpenTestSession(t *testing.T, pool *fakeSV2Pool) *sv2Conn {
	t.Helper()
	conn := pool.accept(t)
	pc := pool.respond(t, conn)
	deadline := time.Now().Add(5 * time.Second)
	f, err := pc.recv(deadline)
	if err != nil || f.typ != sv2SetupConnection {
		t.Fatalf("setup: %v %#x", err, f.typ)
	}
	if err := pc.send(sv2SetupConnectionSuccess, []byte{2, 0, 0, 0, 0, 0}); err != nil {
		t.Fatal(err)
	}
	f, err = pc.recv(deadline)
	if err != nil || f.typ != sv2OpenExtendedChannel {
		t.Fatalf("open: %v %#x", err, f.typ)
	}
	if err := pc.send(sv2OpenExtendedSuccess, sv2SuccessMsg(7, []byte{0xaa, 0xbb, 0xcc, 0xdd}, 4)); err != nil {
		t.Fatal(err)
	}
	return pc
}

// #521: non-template SV2 frames (SetTarget, unactivated future jobs) must not keep a wedged SV2 session alive.
func TestSV2NotifyTimeoutReconnectsDespiteNonTemplateFrames(t *testing.T) {
	pool := newFakeSV2Pool(t)
	c, _, m, _ := testCollector(t, pool.url(nil), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 250 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	events := make(chan IngestEvent, 8)
	c.Event = func(e IngestEvent) { events <- e }
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	pc := sv2OpenTestSession(t, pool)
	stopFrames := make(chan struct{})
	go func() {
		tick := time.NewTicker(40 * time.Millisecond)
		defer tick.Stop()
		merkle := [][]byte{bytes.Repeat([]byte{1}, 32)}
		suffix := []byte{0xff, 0xff, 0xff, 0xff, 0x00}
		for i := uint32(1); ; i++ {
			select {
			case <-stopFrames:
				return
			case <-tick.C:
				var err error
				if i%2 == 0 {
					err = pc.send(sv2SetTarget, make([]byte, 36))
				} else {
					// Future job without SetNewPrevHash: held, never activated as a template.
					err = pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, i, nil, 0x20000000, merkle, sv2TestPrefix, suffix))
				}
				if err != nil {
					return
				}
			}
		}
	}()

	e := nextEvent(t, events)
	close(stopFrames)
	if e.Kind != "session" || e.Templates != 0 {
		t.Fatalf("unexpected session event: %+v", e)
	}
	if end, _ := e.Detail["end"].(string); !strings.HasPrefix(end, "no sv2 template for ") {
		t.Errorf("session end = %q, want prefix %q", end, "no sv2 template for ")
	}
	sv2OpenTestSession(t, pool)
	if m.Reconnects.Load() < 1 {
		t.Errorf("reconnects = %d, want >= 1", m.Reconnects.Load())
	}
	if h := m.LastNotifyHeight.Load(); h != 0 {
		t.Errorf("LastNotifyHeight = %d, want 0 (unactivated future jobs must not update height)", h)
	}
}

// Activated SV2 jobs refresh lastNotify and must not trigger spurious reconnects past NotifyTimeout.
func TestSV2ActivatedJobsKeepSessionAlive(t *testing.T) {
	pool := newFakeSV2Pool(t)
	c, docs, m, _ := testCollector(t, pool.url(nil), func(s *StratumConfig) {
		s.ReadTimeout = 5 * time.Second
		s.NotifyTimeout = 200 * time.Millisecond
		s.RetryDelay = 50 * time.Millisecond
	})
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go c.Run(ctx)

	pc := sv2OpenTestSession(t, pool)
	prev := bytes.Repeat([]byte{0x11}, 32)
	merkle := [][]byte{bytes.Repeat([]byte{1}, 32)}
	suffix := []byte{0xff, 0xff, 0xff, 0xff, 0x00}
	if err := pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, 1, nil, 0x20000000, merkle, sv2TestPrefix, suffix)); err != nil {
		t.Fatal(err)
	}
	if err := pc.send(sv2SetNewPrevHash, sv2PrevHashMsg(7, 1, prev, 1797564191, 0x17021709)); err != nil {
		t.Fatal(err)
	}
	nextDoc(t, docs)

	for i := uint32(2); i <= 10; i++ { // 9 * 55 ms = 495 ms > 2 * NotifyTimeout
		nt := uint32(1797564191) + i
		if err := pc.send(sv2NewExtendedMiningJob, sv2JobMsg(7, i, &nt, 0x20000000, merkle, sv2TestPrefix, suffix)); err != nil {
			t.Fatal(err)
		}
		nextDoc(t, docs)
		time.Sleep(55 * time.Millisecond)
	}
	if m.Reconnects.Load() != 0 {
		t.Errorf("spurious sv2 reconnects: %d", m.Reconnects.Load())
	}
}
