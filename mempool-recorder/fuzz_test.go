package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"testing"
)

// Fuzz targets for the bytes the recorder takes from the node over ZMQ and RPC: raw transactions (rawtx, getrawtransaction),
// raw blocks (getblock <hash> 0) and sequence messages. Any input must give a value or an error, never a panic, and
// whatever parses must agree with an independent computation. Run one for longer with
//
//	go test -run '^$' -fuzz '^FuzzParseTx$' -fuzztime 5m .

func seedVectors(f *testing.F) [][]byte {
	v := loadVectors(f)
	var out [][]byte
	for _, t := range v.Txs {
		b, _ := hex.DecodeString(t.Hex)
		out = append(out, b)
	}
	return out
}

// FuzzParseTx: on any bytes, ParseTx returns an error or a transaction whose size, raw bytes and inputs are the
// input's, with BIP141 weight bounds; without the segwit marker the txid and wtxid are dsha256 of the whole input
// and the weight is 4 x size, with it the wtxid is dsha256 of the whole input.
func FuzzParseTx(f *testing.F) {
	for _, b := range seedVectors(f) {
		f.Add(b)
	}
	for _, v := range []string{"0100000001", "02000000000101", "0200000000020000"} {
		b, _ := hex.DecodeString(v)
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		tx, err := ParseTx(b, true)
		if err != nil {
			return
		}
		if tx.Size != len(b) || !bytes.Equal(tx.Raw, b) {
			t.Fatalf("size %d raw %d bytes, input %d", tx.Size, len(tx.Raw), len(b))
		}
		if tx.NumInputs() < 1 || len(tx.Inputs)%OutpointLen != 0 {
			t.Fatalf("inputs %d bytes", len(tx.Inputs))
		}
		for i := range tx.NumInputs() {
			tx.Input(i)
		}
		full := sha256d(b)
		if b[4] == 0 && b[5] == 1 {
			if tx.Wtxid != full || tx.Weight >= 4*len(b) || tx.Weight <= len(b) {
				t.Fatalf("segwit: wtxid %s weight %d for %d bytes", tx.Wtxid, tx.Weight, len(b))
			}
		} else if tx.Txid != full || tx.Wtxid != full || tx.Weight != 4*len(b) {
			t.Fatalf("legacy: txid %s wtxid %s weight %d for %d bytes", tx.Txid, tx.Wtxid, tx.Weight, len(b))
		}
		if tx.VSize()*4 < tx.Weight || tx.VSize()*4 >= tx.Weight+4 {
			t.Fatalf("vsize %d for weight %d", tx.VSize(), tx.Weight)
		}
	})
}

// src hands out fuzzer bytes (zeros once they run out), so any input describes one transaction.
type src struct{ b []byte }

func (s *src) byte() byte {
	if len(s.b) == 0 {
		return 0
	}
	c := s.b[0]
	s.b = s.b[1:]
	return c
}

func (s *src) bytes(n int) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = s.byte()
	}
	return out
}

// varint is an independent CompactSize encoder. width 0 is the canonical form; 1, 2 and 3 force the 3-, 5- and
// 9-byte forms (non-canonical for small values: the node never sends them, but the parser must read them right).
func varint(n int, width byte) []byte {
	switch {
	case n < 0xfd && width == 0:
		return []byte{byte(n)}
	case n <= 0xffff && width <= 1:
		return binary.LittleEndian.AppendUint16([]byte{0xfd}, uint16(n))
	case n <= 0xffffffff && width <= 2:
		return binary.LittleEndian.AppendUint32([]byte{0xfe}, uint32(n))
	default:
		return binary.LittleEndian.AppendUint64([]byte{0xff}, uint64(n))
	}
}

// buildTx serialises a transaction described by the fuzzer: its full serialization, the non-witness one (what the
// txid hashes) and the concatenated prevouts.
func buildTx(s *src) (full, base, prevouts []byte, segwit bool) {
	wide := s.byte() % 4
	segwit = s.byte()&1 == 1
	nIn, nOut := 1+int(s.byte()%4), int(s.byte()%4)
	version, lock := s.bytes(4), s.bytes(4)
	var io []byte
	io = append(io, varint(nIn, wide)...)
	for range nIn {
		p := s.bytes(OutpointLen)
		prevouts = append(prevouts, p...)
		io = append(io, p...)
		script := s.bytes(int(s.byte() % 80))
		io = append(append(append(io, varint(len(script), wide)...), script...), s.bytes(4)...)
	}
	io = append(io, varint(nOut, wide)...)
	for range nOut {
		io = append(io, s.bytes(8)...)
		script := s.bytes(int(s.byte()) * 2) // up to 510: CompactSize's 3-byte form
		io = append(append(io, varint(len(script), wide)...), script...)
	}
	base = append(append(append([]byte{}, version...), io...), lock...)
	if !segwit {
		return base, base, prevouts, false
	}
	full = append(append([]byte{}, version...), 0, 1)
	full = append(full, io...)
	for range nIn {
		items := int(s.byte() % 4)
		full = append(full, varint(items, wide)...)
		for range items {
			item := s.bytes(int(s.byte() % 100))
			full = append(append(full, varint(len(item), wide)...), item...)
		}
	}
	return append(full, lock...), base, prevouts, true
}

// FuzzTxRoundTrip: a transaction serialised independently from any description parses back to its parts: txid =
// dsha256 of the non-witness serialization, wtxid = dsha256 of the full one, BIP141 weight, its prevouts in order;
// and the same transaction inside a block (after a coinbase) parses to the same values.
func FuzzTxRoundTrip(f *testing.F) {
	f.Add([]byte{})
	f.Add([]byte{0, 1, 3, 3, 2, 0, 0, 0})
	f.Add(bytes.Repeat([]byte{0xff}, 600))
	f.Fuzz(func(t *testing.T, desc []byte) {
		full, base, prevouts, segwit := buildTx(&src{b: desc})
		tx, err := ParseTx(full, false)
		if err != nil {
			t.Fatalf("valid transaction %x: %v", full, err)
		}
		want := Tx{Txid: sha256d(base), Wtxid: sha256d(full), Size: len(full), Weight: 3*len(base) + len(full), Inputs: prevouts}
		if !segwit {
			want.Wtxid = want.Txid
		}
		if tx.Txid != want.Txid || tx.Wtxid != want.Wtxid || tx.Size != want.Size || tx.Weight != want.Weight ||
			!bytes.Equal(tx.Inputs, want.Inputs) {
			t.Fatalf("%x: got %+v, want %+v", full, tx, want)
		}
		coinbase, _ := hex.DecodeString(loadVectors(t).Txs[0].Hex)
		blk := append(append(append(bytes.Repeat([]byte{7}, 80), 2), coinbase...), full...)
		b, err := ParseBlock(blk)
		if err != nil || len(b.Txs) != 2 || b.Txs[1].Txid != want.Txid || b.Txs[1].Wtxid != want.Wtxid ||
			b.Txs[1].Weight != want.Weight || b.Hash != sha256d(blk[:80]) {
			t.Fatalf("in a block: %v", err)
		}
	})
}

// FuzzParseBlock: on any bytes, ParseBlock returns an error or a block whose hash is dsha256 of the header, with at
// least one transaction (Txs[0] is the coinbase: the recorder slices Txs[1:]), whose transactions fill the rest of
// the input exactly.
func FuzzParseBlock(f *testing.F) {
	g, _ := hex.DecodeString(loadVectors(f).Genesis.Hex)
	f.Add(g)
	f.Fuzz(func(t *testing.T, b []byte) {
		blk, err := ParseBlock(b)
		if err != nil {
			return
		}
		if blk.Hash != sha256d(b[:80]) || len(blk.Txs) == 0 {
			t.Fatalf("hash %s, %d transactions", blk.Hash, len(blk.Txs))
		}
		n := 80 + len(varint(len(blk.Txs), 0))
		if b[80] >= 0xfd {
			n = 80 + map[byte]int{0xfd: 3, 0xfe: 5, 0xff: 9}[b[80]]
		}
		for _, tx := range blk.Txs {
			n += tx.Size
		}
		if n != len(b) {
			t.Fatalf("transactions cover %d of %d bytes", n, len(b))
		}
	})
}

// FuzzDecodeSequence: any ZMQ sequence frames decode to an error or to an event that re-encodes to the same frames.
func FuzzDecodeSequence(f *testing.F) {
	h := bytes.Repeat([]byte{0xab}, 32)
	f.Add(append(append(append([]byte{}, h...), 'A'), 1, 2, 3, 4, 5, 6, 7, 8), []byte{1, 0, 0, 0})
	f.Add(append(append([]byte{}, h...), 'C'), []byte{0, 0, 0, 0})
	f.Add(append(append([]byte{}, h...), 'X'), []byte{0, 0, 0})
	f.Fuzz(func(t *testing.T, body, counter []byte) {
		ev, err := decodeSequence(body, counter, 42)
		if err != nil {
			return
		}
		d := ev.Hash
		var re []byte
		for i := range d {
			re = append(re, d[31-i])
		}
		re = append(re, ev.Kind)
		if ev.Kind == 'A' || ev.Kind == 'R' {
			re = binary.LittleEndian.AppendUint64(re, ev.MSeq)
		} else if ev.MSeq != 0 {
			t.Fatalf("%c with a mempool sequence", ev.Kind)
		}
		if !bytes.Equal(re, body) || !bytes.Equal(binary.LittleEndian.AppendUint32(nil, ev.ZSeq), counter) || ev.At != 42 {
			t.Fatalf("re-encoded %x %d, got %x %x", re, ev.ZSeq, body, counter)
		}
	})
}
