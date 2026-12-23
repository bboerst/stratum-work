package main

// Stratum V2 client mode (--url stratum2+tcp://host:port/<authority key>): the collector opens one extended mining
// channel and records every job the pool activates as a template, in the same shape as a mining.notify so the
// sinks, the schema and every reader stay unchanged.
//
// Protocol: https://github.com/stratum-mining/sv2-spec (04-Protocol-Security: Noise NX handshake with
// ElligatorSwift keys, ChaCha20-Poly1305 transport, certificate signed by the pool's authority key;
// 05-Mining-Protocol: SetupConnection, OpenExtendedMiningChannel, NewExtendedMiningJob, SetNewPrevHash).
//
// Mapping of an activated extended job to the notify fields:
//   job_id          the SV2 job id, decimal
//   prev_hash       SetNewPrevHash.prev_hash in stratum order (each 4-byte word of the header bytes reversed)
//   coinbase1/2     coinbase_tx_prefix / coinbase_tx_suffix (the coinbase is prefix + extranonce + suffix)
//   merkle_branches merkle_path
//   version, nbits  as sent, 8 hex digits
//   ntime           the job's min_ntime, or for a future job the activating SetNewPrevHash's min_ntime
//   clean_jobs      true when a SetNewPrevHash activated the job (all earlier jobs are void), false otherwise
//   extranonce1     the channel's extranonce_prefix; extranonce2_length its extranonce_size
// A non-future job is recorded when it arrives; a future job when the SetNewPrevHash that activates it arrives
// (before that it can't be mined: its parent isn't known), with that message's receipt time.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/ellswift"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"golang.org/x/crypto/chacha20poly1305"
)

const sv2Scheme = "stratum2+tcp"

func isSV2URL(raw string) bool { return strings.HasPrefix(strings.ToLower(raw), sv2Scheme+"://") }

// parseSV2URL parses stratum2+tcp://host:port/<authority public key, base58check>.
func parseSV2URL(raw string) (string, int, *btcec.PublicKey, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", 0, nil, err
	}
	if u.Scheme != sv2Scheme {
		return "", 0, nil, fmt.Errorf("unrecognized scheme %s", u.Scheme)
	}
	if u.Hostname() == "" || u.Port() == "" {
		return "", 0, nil, errors.New("stratum2+tcp URL needs host and port")
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port < 0 || port > 65535 {
		return "", 0, nil, fmt.Errorf("invalid port %q", u.Port())
	}
	key := strings.Trim(u.Path, "/")
	if key == "" {
		return "", 0, nil, errors.New("stratum2+tcp URL needs the pool's authority public key as its path")
	}
	pub, err := parseSV2AuthorityKey(key)
	if err != nil {
		return "", 0, nil, fmt.Errorf("authority key: %w", err)
	}
	return u.Hostname(), port, pub, nil
}

// parseSV2AuthorityKey decodes an authority public key as pools publish it: base58check of the version bytes
// [1, 0] and the 32-byte x-only key.
func parseSV2AuthorityKey(s string) (*btcec.PublicKey, error) {
	b, err := base58CheckDecode(s)
	if err != nil {
		return nil, err
	}
	if len(b) != 34 || b[0] != 1 || b[1] != 0 {
		return nil, errors.New("not a version-1 x-only key")
	}
	return schnorr.ParsePubKey(b[2:])
}

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

func base58CheckDecode(s string) ([]byte, error) {
	n := new(big.Int)
	for i := 0; i < len(s); i++ {
		d := strings.IndexByte(base58Alphabet, s[i])
		if d < 0 {
			return nil, errors.New("invalid base58 character")
		}
		n.Mul(n, big.NewInt(58)).Add(n, big.NewInt(int64(d)))
	}
	b := n.Bytes()
	for i := 0; i < len(s) && s[i] == '1'; i++ {
		b = append([]byte{0}, b...)
	}
	if len(b) < 5 {
		return nil, errors.New("too short")
	}
	payload, check := b[:len(b)-4], b[len(b)-4:]
	h := sha256.Sum256(payload)
	h = sha256.Sum256(h[:])
	if !bytes.Equal(h[:4], check) {
		return nil, errors.New("bad checksum")
	}
	return payload, nil
}

// ── Noise NX (initiator) ─────────────────────────────────────────────────────────────────────────────────────────

const sv2NoiseProtocol = "Noise_NX_Secp256k1+EllSwift_ChaChaPoly_SHA256"

// sv2Act2Len: responder ephemeral key (64), encrypted static key (64+16), encrypted signature message (74+16).
const sv2Act2Len = 64 + 80 + 90

type sv2Cipher struct {
	k [32]byte
	n uint64
}

func (c *sv2Cipher) nonce() []byte {
	var nb [12]byte
	binary.LittleEndian.PutUint64(nb[4:], c.n)
	return nb[:]
}

func (c *sv2Cipher) seal(ad, pt []byte) []byte {
	a, _ := chacha20poly1305.New(c.k[:])
	out := a.Seal(nil, c.nonce(), pt, ad)
	c.n++
	return out
}

func (c *sv2Cipher) open(ad, ct []byte) ([]byte, error) {
	a, _ := chacha20poly1305.New(c.k[:])
	out, err := a.Open(nil, c.nonce(), ct, ad)
	if err != nil {
		return nil, err
	}
	c.n++
	return out, nil
}

type noiseState struct {
	h, ck  [32]byte
	c      sv2Cipher
	hasKey bool
}

func newNoiseState() *noiseState {
	s := &noiseState{}
	s.h = sha256.Sum256([]byte(sv2NoiseProtocol)) // the name is longer than 32 bytes
	s.ck = s.h
	s.mixHash(nil) // empty prologue
	return s
}

func (s *noiseState) mixHash(d []byte) { s.h = sha256.Sum256(append(s.h[:], d...)) }

func hmacSHA256(key, data []byte) []byte {
	var k [64]byte
	copy(k[:], key)
	var ip, op [64]byte
	for i := range k {
		ip[i], op[i] = k[i]^0x36, k[i]^0x5c
	}
	in := sha256.Sum256(append(ip[:], data...))
	out := sha256.Sum256(append(op[:], in[:]...))
	return out[:]
}

func noiseHKDF(ck, ikm []byte) (o1, o2 [32]byte) {
	t := hmacSHA256(ck, ikm)
	copy(o1[:], hmacSHA256(t, []byte{1}))
	copy(o2[:], hmacSHA256(t, append(o1[:], 2)))
	return
}

func (s *noiseState) mixKey(ikm []byte) {
	var k [32]byte
	s.ck, k = noiseHKDF(s.ck[:], ikm)
	s.c, s.hasKey = sv2Cipher{k: k}, true
}

func (s *noiseState) encryptAndHash(pt []byte) []byte {
	ct := pt
	if s.hasKey {
		ct = s.c.seal(s.h[:], pt)
	}
	s.mixHash(ct)
	return ct
}

func (s *noiseState) decryptAndHash(ct []byte) ([]byte, error) {
	pt := ct
	if s.hasKey {
		var err error
		if pt, err = s.c.open(s.h[:], ct); err != nil {
			return nil, err
		}
	}
	s.mixHash(ct)
	return pt, nil
}

// split gives the transport ciphers: initiator→responder, responder→initiator.
func (s *noiseState) split() (sv2Cipher, sv2Cipher) {
	a, b := noiseHKDF(s.ck[:], nil)
	return sv2Cipher{k: a}, sv2Cipher{k: b}
}

// sv2Cert is the pool's signature noise message: its static key certified by the authority key.
type sv2Cert struct {
	Version                  uint16
	ValidFrom, NotValidAfter uint32
}

// ellswiftX decodes a 64-byte ElligatorSwift encoding to its x-coordinate.
func ellswiftX(e [64]byte) ([32]byte, error) {
	var u, t btcec.FieldVal
	u.SetByteSlice(e[:32])
	t.SetByteSlice(e[32:])
	u.Normalize()
	t.Normalize()
	x, err := ellswift.XSwiftEC(&u, &t)
	if err != nil {
		return [32]byte{}, err
	}
	return *x.Bytes(), nil
}

// noiseInitiate runs the initiator's side of the handshake on rw and checks the pool's certificate against the
// authority key at now. It returns the transport ciphers (send, receive).
func noiseInitiate(rw io.ReadWriter, authority *btcec.PublicKey, now time.Time) (sv2Cipher, sv2Cipher, sv2Cert, error) {
	var cert sv2Cert
	s := newNoiseState()
	priv, epub, err := ellswift.EllswiftCreate()
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, err
	}
	s.mixHash(epub[:])
	s.encryptAndHash(nil)
	if _, err := rw.Write(epub[:]); err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, err
	}
	var m [sv2Act2Len]byte
	if _, err := io.ReadFull(rw, m[:]); err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, fmt.Errorf("handshake reply: %w", err)
	}
	var re, rs [64]byte
	copy(re[:], m[:64])
	s.mixHash(re[:])
	ee, err := ellswift.V2Ecdh(priv, re, epub, true)
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, err
	}
	s.mixKey(ee[:])
	rsb, err := s.decryptAndHash(m[64:144])
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, fmt.Errorf("handshake: pool static key: %w", err)
	}
	copy(rs[:], rsb)
	es, err := ellswift.V2Ecdh(priv, rs, epub, true)
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, err
	}
	s.mixKey(es[:])
	sig, err := s.decryptAndHash(m[144:])
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, fmt.Errorf("handshake: certificate: %w", err)
	}
	cert.Version = binary.LittleEndian.Uint16(sig[0:2])
	cert.ValidFrom = binary.LittleEndian.Uint32(sig[2:6])
	cert.NotValidAfter = binary.LittleEndian.Uint32(sig[6:10])
	if cert.Version != 0 {
		return sv2Cipher{}, sv2Cipher{}, cert, fmt.Errorf("handshake: certificate version %d not supported", cert.Version)
	}
	x, err := ellswiftX(rs)
	if err != nil {
		return sv2Cipher{}, sv2Cipher{}, cert, err
	}
	digest := sha256.Sum256(append(append([]byte{}, sig[:10]...), x[:]...))
	sg, err := schnorr.ParseSignature(sig[10:74])
	if err != nil || !sg.Verify(digest[:], authority) {
		return sv2Cipher{}, sv2Cipher{}, cert, errors.New("handshake: the pool's certificate is not signed by the authority key")
	}
	if u := now.Unix(); u < int64(cert.ValidFrom) || u > int64(cert.NotValidAfter) {
		return sv2Cipher{}, sv2Cipher{}, cert, fmt.Errorf("handshake: certificate valid %d..%d, not now", cert.ValidFrom, cert.NotValidAfter)
	}
	tx, rx := s.split()
	return tx, rx, cert, nil
}

// ── framing ──────────────────────────────────────────────────────────────────────────────────────────────────────

const (
	sv2MaxChunk   = 65519 // plaintext bytes per Noise message (65535 with the tag)
	sv2MaxPayload = 1<<24 - 1
	sv2ChannelBit = 0x8000 // extension_type's channel_msg bit
)

// Mining protocol message types (extension 0).
const (
	sv2SetupConnection        = 0x00
	sv2SetupConnectionSuccess = 0x01
	sv2SetupConnectionError   = 0x02
	sv2OpenStandardChannel    = 0x10
	sv2OpenChannelError       = 0x12
	sv2OpenExtendedChannel    = 0x13
	sv2OpenExtendedSuccess    = 0x14
	sv2NewMiningJob           = 0x15
	sv2CloseChannel           = 0x18
	sv2SetExtranoncePrefix    = 0x19
	sv2NewExtendedMiningJob   = 0x1f
	sv2SetNewPrevHash         = 0x20
	sv2SetTarget              = 0x21
	sv2Reconnect              = 0x25
)

type sv2Frame struct {
	ext     uint16
	typ     byte
	payload []byte
	ts      int64 // receipt time of the bytes that completed the frame (kernel if available), ns
	app     int64
}

// sv2Reader reads whole bytes off the connection keeping the timestamps of the read that completed them, like
// lineReader for SV1.
type sv2Reader struct {
	conn  net.Conn
	rx    *rxConn
	buf   []byte
	chunk []byte
	last  line
}

func newSV2Reader(c net.Conn) *sv2Reader {
	return &sv2Reader{conn: c, rx: newRxConn(c), chunk: make([]byte, 64<<10)}
}

func (r *sv2Reader) Read(p []byte) (int, error) {
	if len(r.buf) == 0 {
		if err := r.fill(); err != nil {
			return 0, err
		}
	}
	n := copy(p, r.buf)
	r.buf = r.buf[n:]
	return n, nil
}

func (r *sv2Reader) Write(p []byte) (int, error) { return r.conn.Write(p) }

func (r *sv2Reader) fill() error {
	var n int
	var kts int64
	var err error
	if r.rx != nil {
		n, kts, err = r.rx.read(r.chunk)
	} else {
		n, err = r.conn.Read(r.chunk)
	}
	if n > 0 {
		now := time.Now()
		r.buf = append(r.buf, r.chunk[:n]...)
		r.last = line{ts: now.UnixNano(), app: now.UnixNano(), mono: monoNs()}
		if kts > 0 {
			r.last.ts = kts
		}
		return nil
	}
	if err == nil {
		err = io.ErrNoProgress
	}
	return err
}

type sv2Conn struct {
	r      *sv2Reader
	tx, rx sv2Cipher
}

func (c *sv2Conn) send(typ byte, payload []byte) error {
	if len(payload) > sv2MaxPayload {
		return errors.New("payload too long")
	}
	out := c.tx.seal(nil, sv2Header(0, typ, len(payload)))
	for off := 0; off < len(payload); off += sv2MaxChunk {
		out = append(out, c.tx.seal(nil, payload[off:min(off+sv2MaxChunk, len(payload))])...)
	}
	_, err := c.r.Write(out)
	return err
}

func sv2Header(ext uint16, typ byte, n int) []byte {
	h := make([]byte, 6)
	binary.LittleEndian.PutUint16(h, ext)
	h[2], h[3], h[4], h[5] = typ, byte(n), byte(n>>8), byte(n>>16)
	return h
}

func (c *sv2Conn) recv(deadline time.Time) (sv2Frame, error) {
	_ = c.r.conn.SetReadDeadline(deadline)
	var eh [22]byte
	if _, err := io.ReadFull(c.r, eh[:]); err != nil {
		return sv2Frame{}, err
	}
	h, err := c.rx.open(nil, eh[:])
	if err != nil {
		return sv2Frame{}, fmt.Errorf("frame header: %w", err)
	}
	f := sv2Frame{ext: binary.LittleEndian.Uint16(h), typ: h[2]}
	n := int(h[3]) | int(h[4])<<8 | int(h[5])<<16
	f.payload = make([]byte, 0, n)
	ct := make([]byte, sv2MaxChunk+16)
	for rem := n; rem > 0; {
		k := min(rem, sv2MaxChunk)
		if _, err := io.ReadFull(c.r, ct[:k+16]); err != nil {
			return sv2Frame{}, err
		}
		pt, err := c.rx.open(nil, ct[:k+16])
		if err != nil {
			return sv2Frame{}, fmt.Errorf("frame payload: %w", err)
		}
		f.payload = append(f.payload, pt...)
		rem -= k
	}
	f.ts, f.app = c.r.last.ts, c.r.last.app
	return f, nil
}

// ── message encoding ─────────────────────────────────────────────────────────────────────────────────────────────

type sv2Writer struct{ b bytes.Buffer }

func (w *sv2Writer) u8(v byte) { w.b.WriteByte(v) }
func (w *sv2Writer) u16(v uint16) {
	var x [2]byte
	binary.LittleEndian.PutUint16(x[:], v)
	w.b.Write(x[:])
}
func (w *sv2Writer) u32(v uint32) {
	var x [4]byte
	binary.LittleEndian.PutUint32(x[:], v)
	w.b.Write(x[:])
}
func (w *sv2Writer) str(s string) {
	if len(s) > 255 {
		s = s[:255]
	}
	w.b.WriteByte(byte(len(s)))
	w.b.WriteString(s)
}

type sv2Parser struct {
	b   []byte
	err error
}

func (p *sv2Parser) take(n int) []byte {
	if p.err != nil || n > len(p.b) {
		p.err = errors.New("message too short")
		return make([]byte, n)
	}
	v := p.b[:n]
	p.b = p.b[n:]
	return v
}
func (p *sv2Parser) u8() byte      { return p.take(1)[0] }
func (p *sv2Parser) u16() uint16   { return binary.LittleEndian.Uint16(p.take(2)) }
func (p *sv2Parser) u32() uint32   { return binary.LittleEndian.Uint32(p.take(4)) }
func (p *sv2Parser) str() string   { return string(p.take(int(p.u8()))) }
func (p *sv2Parser) b032() []byte  { return p.take(int(p.u8())) } // B0_32 / B0_255: one length byte
func (p *sv2Parser) b064k() []byte { return p.take(int(p.u16())) }
func (p *sv2Parser) u256() []byte  { return p.take(32) }

func sv2SetupConnectionMsg(host string, port int, vendor string) []byte {
	var w sv2Writer
	w.u8(0)  // protocol: mining
	w.u16(2) // min_version
	w.u16(2) // max_version
	w.u32(0) // flags: none (extended jobs, no work selection, no version rolling required)
	w.str(host)
	w.u16(uint16(port))
	w.str(vendor)
	w.str("") // hardware_version
	w.str(version)
	w.str("") // device_id
	return w.b.Bytes()
}

// sv2NominalHashrate is what the collector declares for its channel. It never submits; pools use the value for the
// starting share target only.
const sv2NominalHashrate float32 = 1e12

func sv2OpenExtendedMsg(reqID uint32, user string) []byte {
	var w sv2Writer
	w.u32(reqID)
	w.str(user)
	var hr [4]byte
	binary.LittleEndian.PutUint32(hr[:], math.Float32bits(sv2NominalHashrate))
	w.b.Write(hr[:])
	w.b.Write(bytes.Repeat([]byte{0xff}, 32)) // max_target: any
	w.u16(0)                                  // min_extranonce_size: the pool's choice
	return w.b.Bytes()
}

type sv2ExtJob struct {
	channel, id    uint32
	future         bool
	minNtime       uint32
	version        uint32
	merkle         [][]byte
	prefix, suffix []byte
}

func parseSV2ExtJob(b []byte) (sv2ExtJob, error) {
	p := &sv2Parser{b: b}
	var j sv2ExtJob
	j.channel, j.id = p.u32(), p.u32()
	switch p.u8() { // min_ntime: OPTION[U32]
	case 0:
		j.future = true
	case 1:
		j.minNtime = p.u32()
	default:
		return j, errors.New("min_ntime: bad option tag")
	}
	j.version = p.u32()
	p.u8() // version_rolling_allowed
	n := int(p.u8())
	for i := 0; i < n; i++ {
		j.merkle = append(j.merkle, p.u256())
	}
	j.prefix, j.suffix = p.b064k(), p.b064k()
	if p.err != nil {
		return j, p.err
	}
	if len(p.b) != 0 {
		return j, fmt.Errorf("%d trailing bytes", len(p.b))
	}
	return j, nil
}

type sv2PrevHash struct {
	channel, job    uint32
	prev            []byte // header byte order
	minNtime, nbits uint32
}

func parseSV2PrevHash(b []byte) (sv2PrevHash, error) {
	p := &sv2Parser{b: b}
	var s sv2PrevHash
	s.channel, s.job = p.u32(), p.u32()
	s.prev = p.u256()
	s.minNtime, s.nbits = p.u32(), p.u32()
	if p.err != nil {
		return s, p.err
	}
	return s, nil
}

// stratumPrevHash turns a header-order hash into stratum's mining.notify order: each 4-byte word reversed.
func stratumPrevHash(h []byte) string {
	o := make([]byte, len(h))
	for i := 0; i+4 <= len(h); i += 4 {
		o[i], o[i+1], o[i+2], o[i+3] = h[i+3], h[i+2], h[i+1], h[i]
	}
	return hex.EncodeToString(o)
}

func hex8(v uint32) string { return fmt.Sprintf("%08x", v) }

// sv2Params builds the notify fields of an activated job (see the mapping at the top of the file).
func sv2Params(j sv2ExtJob, prev sv2PrevHash, ntime uint32, clean bool) [9]pyValue {
	var p [9]pyValue
	p[pJobID] = pyString(strconv.FormatUint(uint64(j.id), 10))
	p[pPrevHash] = pyString(stratumPrevHash(prev.prev))
	p[pCoinbase1] = pyString(hex.EncodeToString(j.prefix))
	p[pCoinbase2] = pyString(hex.EncodeToString(j.suffix))
	m := pyValue{kind: pyList, items: []pyValue{}}
	for _, b := range j.merkle {
		m.items = append(m.items, pyString(hex.EncodeToString(b)))
	}
	p[pMerkle] = m
	p[pVersion] = pyString(hex8(j.version))
	p[pNbits] = pyString(hex8(prev.nbits))
	p[pNtime] = pyString(hex8(ntime))
	p[pCleanJobs] = pyValue{kind: pyFalse}
	if clean {
		p[pCleanJobs] = pyValue{kind: pyTrue}
	}
	return p
}

// ── session ──────────────────────────────────────────────────────────────────────────────────────────────────────

// sv2MaxFutureJobs bounds the future jobs held for activation; a pool sending more without a SetNewPrevHash drops
// the oldest.
const sv2MaxFutureJobs = 64

// sv2Channel is one session's channel state (read-goroutine only).
type sv2Channel struct {
	id          uint32
	open        bool
	enPrefix    []byte
	enSize      uint16
	prev        *sv2PrevHash
	future      map[uint32]sv2ExtJob
	futureOrder []uint32
}

func (c *Collector) sv2User() string {
	user, _, _ := strings.Cut(c.cfg.UserPass, ":") // SV2 has no password; the user is the channel's identity
	return user
}

func (c *Collector) sv2Session(ctx context.Context) (err error) {
	c.tracker.Reset()
	c.log.Info("connecting (stratum v2)", "host", c.host, "port", c.port, "proxy", c.cfg.UseProxy)
	conn, err := c.dial(ctx)
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	connected, subscribed := time.Now(), time.Time{}
	c.sessionTemplates = 0
	defer func() { c.event(c.sessionEvent(ctx, connected, subscribed, err, false)) }()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	defer conn.Close()

	r := newSV2Reader(conn)
	c.metrics.KernelTimestamps.Store(r.rx != nil)
	_ = conn.SetDeadline(time.Now().Add(c.cfg.HandshakeTimeout))
	tx, rx, cert, err := noiseInitiate(r, c.sv2Authority, time.Now())
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Time{})
	c.log.Info("connected (noise handshake done)", "kernel_rx_timestamps", r.rx != nil,
		"certificate_valid_until", time.Unix(int64(cert.NotValidAfter), 0).UTC().Format(time.RFC3339))
	sc := &sv2Conn{r: r, tx: tx, rx: rx}

	_ = conn.SetWriteDeadline(time.Now().Add(c.cfg.HandshakeTimeout))
	if err := sc.send(sv2SetupConnection, sv2SetupConnectionMsg(c.host, c.port, "stratum.work collector")); err != nil {
		return err
	}
	f, err := sc.recv(time.Now().Add(c.cfg.HandshakeTimeout))
	if err != nil {
		return fmt.Errorf("SetupConnection: %w", err)
	}
	switch f.typ {
	case sv2SetupConnectionSuccess:
	case sv2SetupConnectionError:
		p := &sv2Parser{b: f.payload}
		flags := p.u32()
		return fmt.Errorf("SetupConnection.Error: %s (flags %#x)", truncate(p.str(), 100), flags)
	default:
		return fmt.Errorf("SetupConnection: unexpected message type %#x", f.typ)
	}
	if err := sc.send(sv2OpenExtendedChannel, sv2OpenExtendedMsg(1, c.sv2User())); err != nil {
		return err
	}
	c.sampleTCPRTT(conn)
	ch := &sv2Channel{future: map[uint32]sv2ExtJob{}}
	handshakeDeadline := time.Now().Add(c.cfg.HandshakeTimeout) // the channel must open within the handshake timeout
	for {
		deadline := handshakeDeadline
		notifyBound := false
		if ch.open {
			var expired bool
			deadline, notifyBound, expired = c.readDeadline(time.Now())
			if expired {
				return c.notifyTimeoutErr("sv2 template", time.Now())
			}
		}
		f, err := sc.recv(deadline)
		if err != nil {
			if notifyBound && isTimeout(err) {
				return c.notifyTimeoutErr("sv2 template", time.Now())
			}
			return err
		}
		if !ch.open {
			if f.typ == sv2OpenExtendedSuccess {
				if err := c.sv2Opened(ch, f.payload); err != nil {
					return err
				}
				subscribed = time.Now()
				c.lastNotify = subscribed
				c.metrics.SetSubscribed(true)
			}
			if f.typ == sv2OpenChannelError {
				p := &sv2Parser{b: f.payload}
				p.u32()
				return fmt.Errorf("OpenExtendedMiningChannel: %s", truncate(p.str(), 100))
			}
		}
		if err := c.sv2Process(ch, f, conn); err != nil {
			return err
		}
	}
}

func (c *Collector) sv2Opened(ch *sv2Channel, b []byte) error {
	p := &sv2Parser{b: b}
	p.u32() // request_id
	ch.id = p.u32()
	p.u256() // target
	ch.enSize = p.u16()
	ch.enPrefix = append([]byte{}, p.b032()...)
	if p.err != nil {
		return fmt.Errorf("OpenExtendedMiningChannel.Success: %w", p.err)
	}
	ch.open = true
	c.extranonce1, c.extranonce2 = pyString(hex.EncodeToString(ch.enPrefix)), pyIntOf(int64(ch.enSize))
	c.log.Info("extended channel open", "channel", ch.id, "extranonce_prefix", hex.EncodeToString(ch.enPrefix),
		"extranonce_size", ch.enSize)
	return nil
}

// sv2Process handles one message after the setup. A malformed job or prev hash is quarantined, not fatal.
func (c *Collector) sv2Process(ch *sv2Channel, f sv2Frame, conn net.Conn) error {
	if f.ext&^sv2ChannelBit != 0 {
		c.log.Info("sv2 extension message ignored", "extension", f.ext&^sv2ChannelBit, "type", f.typ)
		return nil
	}
	switch f.typ {
	case sv2OpenExtendedSuccess, sv2OpenChannelError:
		return nil // handled by the caller
	case sv2NewExtendedMiningJob:
		j, err := parseSV2ExtJob(f.payload)
		if err != nil {
			c.sv2Reject(f, "NewExtendedMiningJob: "+err.Error())
			return nil
		}
		if !ch.open || j.channel != ch.id {
			c.log.Warn("job for another channel ignored", "channel", j.channel)
			return nil
		}
		c.sampleTCPRTT(conn)
		if j.future {
			if _, ok := ch.future[j.id]; !ok {
				ch.futureOrder = append(ch.futureOrder, j.id)
			}
			ch.future[j.id] = j
			for len(ch.futureOrder) > sv2MaxFutureJobs {
				delete(ch.future, ch.futureOrder[0])
				ch.futureOrder = ch.futureOrder[1:]
			}
			c.log.Debug("future job held", "job_id", j.id)
			return nil
		}
		if ch.prev == nil {
			c.sv2Reject(f, "NewExtendedMiningJob before any SetNewPrevHash")
			return nil
		}
		c.recordTemplate(sv2Params(j, *ch.prev, j.minNtime, false), f.ts, f.app)
	case sv2SetNewPrevHash:
		s, err := parseSV2PrevHash(f.payload)
		if err != nil {
			c.sv2Reject(f, "SetNewPrevHash: "+err.Error())
			return nil
		}
		if s.channel != ch.id {
			c.log.Warn("prev hash for another channel ignored", "channel", s.channel)
			return nil
		}
		ch.prev = &s
		j, ok := ch.future[s.job]
		clear(ch.future)
		ch.futureOrder = ch.futureOrder[:0]
		if !ok {
			c.log.Warn("SetNewPrevHash for a job not received", "job_id", s.job)
			return nil
		}
		c.recordTemplate(sv2Params(j, s, s.minNtime, true), f.ts, f.app)
	case sv2SetTarget:
		c.log.Debug("SetTarget")
	case sv2SetExtranoncePrefix:
		p := &sv2Parser{b: f.payload}
		if id := p.u32(); id == ch.id {
			pre := p.b032()
			if p.err == nil {
				ch.enPrefix = append([]byte{}, pre...)
				c.extranonce1 = pyString(hex.EncodeToString(ch.enPrefix))
				c.log.Info("extranonce prefix changed", "extranonce_prefix", hex.EncodeToString(ch.enPrefix))
			}
		}
	case sv2CloseChannel:
		p := &sv2Parser{b: f.payload}
		p.u32()
		return fmt.Errorf("pool closed the channel: %s", truncate(p.str(), 100))
	case sv2Reconnect:
		return errors.New("pool asked to reconnect")
	default:
		c.log.Info("sv2 message", "type", fmt.Sprintf("%#x", f.typ), "len", len(f.payload))
	}
	return nil
}

func (c *Collector) sv2Reject(f sv2Frame, reason string) {
	c.metrics.NotifyMalformed.Add(1)
	c.log.Warn("malformed sv2 message, quarantined", "reason", reason)
	c.reject(Rejection{TsNs: f.ts, Stage: "notify", Reason: "sv2 " + reason, Raw: append(sv2Header(f.ext, f.typ, len(f.payload)), f.payload...)})
}
