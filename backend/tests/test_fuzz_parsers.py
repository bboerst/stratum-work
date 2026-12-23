"""Property-based fuzzing (Hypothesis) of the backend's parsers of untrusted bytes: raw blocks from the public
stale-blocks dataset (stale_import.parse_block, parse_coinbase), transactions from the node (coinbase.strip_witness),
output scripts (both script_address copies), and the coinbase a pool sends in coinbase1 / extranonce / coinbase2
(analytics.invalid_coinbase_no_merkle, template_sets.coinbase_payer, the DATUM tag parser).

Properties: on any input only the documented outcome (a value, ValueError, or None for the pool-facing helpers),
never IndexError or anything else; and values built independently here parse back to exactly their parts (txids are
dsha256 of a non-witness serialization this file writes itself, not one the code under test derives).

Deterministic in CI (derandomize, no example database). FUZZ_EXAMPLES raises the example count for a longer run:
    FUZZ_EXAMPLES=20000 python -m pytest -q tests/test_fuzz_parsers.py
"""
import hashlib
import logging
import os
import pathlib
import sys
import unittest

from hypothesis import HealthCheck, example, given, settings
from hypothesis import strategies as st

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import stale_import as si  # noqa: E402
import template_sets as ts  # noqa: E402
from analytics import invalid_coinbase_no_merkle as icm  # noqa: E402
from analytics import pool_identification as pid  # noqa: E402
from coinbase import strip_witness  # noqa: E402

FUZZ = settings(max_examples=int(os.environ.get("FUZZ_EXAMPLES", "300")), derandomize=True, database=None,
                deadline=None, suppress_health_check=[HealthCheck.too_slow, HealthCheck.data_too_large])


def dsha(b: bytes) -> bytes:
    return hashlib.sha256(hashlib.sha256(b).digest()).digest()


# --- an independent serializer -----------------------------------------------------------------------------------------
def cs(n: int, width: int = 0) -> bytes:
    """CompactSize; width 1-3 force the 3-, 5- and 9-byte forms (non-canonical for small n, still parseable)."""
    if n < 0xFD and width == 0:
        return bytes([n])
    if n <= 0xFFFF and width <= 1:
        return b"\xfd" + n.to_bytes(2, "little")
    if n <= 0xFFFFFFFF and width <= 2:
        return b"\xfe" + n.to_bytes(4, "little")
    return b"\xff" + n.to_bytes(8, "little")


NULL_PREVOUT = bytes(32) + b"\xff" * 4


@st.composite
def txs(draw, coinbase=False):
    """(full serialization, non-witness serialization, parts) of a transaction with arbitrary contents."""
    w = draw(st.integers(0, 3)) if draw(st.integers(0, 4)) == 0 else 0      # mostly canonical CompactSizes
    n_in = 1 if coinbase else draw(st.integers(1, 3))
    ins = [(NULL_PREVOUT if coinbase else draw(st.binary(min_size=36, max_size=36)), draw(st.binary(max_size=100)),
            draw(st.binary(min_size=4, max_size=4))) for _ in range(n_in)]
    outs = draw(st.lists(st.tuples(st.integers(0, 2**64 - 1), st.binary(max_size=300)), min_size=1 if coinbase else 0,
                         max_size=3))
    segwit = draw(st.booleans())
    wit = [draw(st.lists(st.binary(max_size=80), max_size=3)) for _ in range(n_in)] if segwit else []
    version, lock = draw(st.binary(min_size=4, max_size=4)), draw(st.binary(min_size=4, max_size=4))
    io = cs(n_in, w) + b"".join(p + cs(len(s), w) + s + q for p, s, q in ins)
    io += cs(len(outs), w) + b"".join(v.to_bytes(8, "little") + cs(len(s), w) + s for v, s in outs)
    base = version + io + lock
    full = version + b"\x00\x01" + io + b"".join(cs(len(st_), w) + b"".join(cs(len(x), w) + x for x in st_)
                                                 for st_ in wit) + lock if segwit else base
    return full, base, {"script_sig": ins[0][1], "outs": outs}


@st.composite
def blocks(draw):
    """(raw block, its transactions as (full, base, parts))."""
    tx_list = [draw(txs(coinbase=True))] + draw(st.lists(txs(), max_size=4))
    raw = draw(st.binary(min_size=80, max_size=80)) + cs(len(tx_list), draw(st.integers(0, 1)) * draw(st.integers(0, 3)))
    return raw + b"".join(t[0] for t in tx_list), tx_list


@st.composite
def mutated(draw, inner):
    """A valid value broken in one to three ways: truncated, a byte changed, bytes inserted or deleted."""
    b = bytearray(draw(inner))
    for _ in range(draw(st.integers(1, 3))):
        op, k = draw(st.integers(0, 3)), draw(st.integers(0, len(b)))
        if op == 0:
            del b[k:]
        elif op == 1 and k < len(b):
            b[k] = draw(st.integers(0, 255))
        elif op == 2:
            b[k:k] = draw(st.binary(min_size=1, max_size=9))
        else:
            del b[k:k + draw(st.integers(1, 9))]
    return bytes(b)


@st.composite
def flipped(draw, inner):
    """A valid value with exactly one byte changed (same length: past the length checks)."""
    b = bytearray(draw(inner))
    k = draw(st.one_of(st.sampled_from([0, 1, len(b) - 1]), st.integers(0, len(b) - 1)))   # the ends hold the checks
    b[k] = (b[k] + draw(st.integers(1, 255))) % 256
    return bytes(b)


# --- an independent reference parser (Bitcoin Core's layout; a segwit flag other than 1 is invalid) ------------------
class Cur:
    def __init__(self, b: bytes, i: int = 0):
        self.b, self.i = b, i

    def take(self, n: int) -> bytes:
        if n > len(self.b) - self.i:
            raise ValueError("short")
        self.i += n
        return self.b[self.i - n:self.i]

    def cs(self) -> int:
        x = self.take(1)[0]
        return x if x < 0xFD else int.from_bytes(self.take({0xFD: 2, 0xFE: 4, 0xFF: 8}[x]), "little")


def ref_tx(c: Cur):
    """(full, non-witness) serialization of the transaction at the cursor."""
    start = c.i
    version = c.take(4)
    segwit = c.b[c.i:c.i + 1] == b"\x00" and c.b[c.i + 1:c.i + 2] not in (b"", b"\x00")
    if segwit:
        if c.take(2)[1] != 1:
            raise ValueError("unknown segwit flag")
    io_start = c.i
    n_in = c.cs()
    for _ in range(n_in):
        c.take(36)
        c.take(c.cs())
        c.take(4)
    for _ in range(c.cs()):
        c.take(8)
        c.take(c.cs())
    io = c.b[io_start:c.i]
    if segwit:
        for _ in range(n_in):
            for _ in range(c.cs()):
                c.take(c.cs())
    lock = c.take(4)
    return c.b[start:c.i], version + io + lock


def ref_block(raw: bytes):
    c = Cur(raw)
    c.take(80)
    n = c.cs()
    out = [ref_tx(c) for _ in range(n)]
    if not out or c.i != len(raw):
        raise ValueError("bad block")
    return out


def expected_block(raw, tx_list):
    bases = [t[1] for t in tx_list]
    base_size = len(raw) - sum(len(t[0]) for t in tx_list) + sum(len(b) for b in bases)
    return {"header": raw[:80], "txs": [t[0] for t in tx_list], "txids": [dsha(b) for b in bases],
            "coinbase": bases[0], "size": len(raw), "weight": 3 * base_size + len(raw)}


class BlockParsingFuzz(unittest.TestCase):
    @FUZZ
    @given(blocks())
    def test_constructed_block_parses_to_its_parts(self, blk):
        raw, tx_list = blk
        self.assertEqual(si.parse_block(raw), expected_block(raw, tx_list))

    @FUZZ
    @given(st.one_of(mutated(blocks().map(lambda b: b[0])), st.binary(max_size=400)))
    # Regression: a transaction with segwit flag 2 was accepted, its txid hashed over the witness (strip_witness only
    # strips flag 1).
    @example(bytes.fromhex("00" * 80 + "02" + "01000000" + "01" + "00" * 32 + "ff" * 4 + "0151" + "ff" * 4 + "01" + "00" * 8
                           + "00" + "00" * 4 + "02000000" + "0002" + "01" + "00" * 36 + "00" + "00" * 4 + "01" + "00" * 8
                           + "00" + "0101aa" + "00" * 4))
    def test_damaged_block_is_valueerror_or_agrees_with_reference(self, raw):
        try:
            got = si.parse_block(raw)
        except ValueError:
            with self.assertRaises(ValueError, msg="the reference parser accepts it"):
                ref_block(raw)
            return
        self.assertEqual([dsha(b) for _, b in ref_block(raw)], got["txids"])


class TransactionFuzz(unittest.TestCase):
    @FUZZ
    @given(txs())
    def test_strip_witness_gives_the_non_witness_serialization(self, tx):
        full, base, _ = tx
        self.assertEqual(strip_witness(full), base)

    @FUZZ
    @given(st.one_of(mutated(txs().map(lambda t: t[0])), st.binary(max_size=200)))
    def test_strip_witness_on_damaged_bytes(self, raw):
        try:
            got = strip_witness(raw)
        except ValueError:
            return
        if raw[4:6] == b"\x00\x01":   # stripped: must be the reference's non-witness form of the same bytes
            c = Cur(raw)
            self.assertEqual(ref_tx(c)[1], got)
            self.assertEqual(c.i, len(raw))
        else:
            self.assertEqual(got, raw)

    @FUZZ
    @given(txs(coinbase=True))
    def test_parse_coinbase_gives_scriptsig_and_outputs(self, tx):
        _, base, parts = tx
        self.assertEqual(si.parse_coinbase(base), (parts["script_sig"], parts["outs"]))

    @FUZZ
    @given(st.one_of(mutated(txs(coinbase=True).map(lambda t: t[1])), st.binary(max_size=200)))
    def test_parse_coinbase_on_damaged_bytes(self, raw):
        try:
            script_sig, outs = si.parse_coinbase(raw)
        except ValueError:
            return
        # Accepted: then it is exactly a coinbase the reference reads the same way, every byte accounted for.
        c = Cur(raw)
        self.assertEqual(ref_tx(c)[0], raw)
        self.assertEqual(c.i, len(raw))
        self.assertTrue(all(len(s) <= len(raw) for _, s in outs) and len(script_sig) <= len(raw))


# --- output scripts --------------------------------------------------------------------------------------------------
std_scripts = st.one_of(
    st.binary(min_size=20, max_size=20).map(lambda h: b"\x76\xa9\x14" + h + b"\x88\xac"),      # P2PKH
    st.binary(min_size=20, max_size=20).map(lambda h: b"\xa9\x14" + h + b"\x87"),              # P2SH
    st.sampled_from([20, 32]).flatmap(lambda n: st.binary(min_size=n, max_size=n)).map(lambda p: bytes([0, len(p)]) + p),
    st.tuples(st.integers(1, 16), st.binary(min_size=2, max_size=40)).map(lambda vp: bytes([0x50 + vp[0], len(vp[1])]) + vp[1]),
)


class ScriptAddressFuzz(unittest.TestCase):
    @FUZZ
    @given(st.one_of(std_scripts, mutated(std_scripts), st.binary(max_size=50)))
    def test_both_copies_agree_and_never_raise(self, spk):
        a = si.script_address(spk)
        self.assertEqual(a, ts.script_address(spk))
        self.assertTrue(a is None or isinstance(a, str))

    @FUZZ
    @given(std_scripts, st.data())
    def test_one_byte_off_is_another_address_or_none(self, spk, data):
        off = data.draw(flipped(st.just(spk)))
        a = si.script_address(off)
        self.assertEqual(a, ts.script_address(off))
        self.assertNotEqual(a, si.script_address(spk))

    @FUZZ
    @given(std_scripts.filter(lambda s: s[0] in (0x76, 0xA9, 0x00)))
    def test_matches_python_bitcoinlib(self, spk):
        from bitcoin.core.script import CScript
        from bitcoin.wallet import CBitcoinAddress
        self.assertEqual(si.script_address(spk), str(CBitcoinAddress.from_scriptPubKey(CScript(spk))))


# --- the coinbase a pool sends ---------------------------------------------------------------------------------------
hexish = st.text(alphabet="0123456789abcdefABCDEF xz", max_size=120)
SILENT_LOG = logging.getLogger("test_fuzz_parsers")
SILENT_LOG.disabled = True


def _build_split_coinbase(version: bytes, pre: bytes, en1: bytes, en2_len: int, post: bytes, seq: bytes,
                          outs: list, lock: bytes):
    script_len = len(pre) + len(en1) + en2_len + len(post)
    cb1 = version + b"\x01" + NULL_PREVOUT + cs(script_len) + pre
    cb2 = post + seq + cs(len(outs))
    cb2 += b"".join(v.to_bytes(8, "little") + cs(len(s)) + s for v, s in outs) + lock
    signed = [v - 2**64 if v >= 2**63 else v for v, _ in outs]
    return cb1.hex(), en1.hex(), en2_len, cb2.hex(), signed


@st.composite
def pool_coinbases(draw):
    """(coinbase1, extranonce1, extranonce2_length, coinbase2, total paid) of a coinbase split around its extranonce,
    the way a pool sends it: the extranonce sits inside the scriptSig."""
    pre, post = draw(st.binary(max_size=40)), draw(st.binary(max_size=40))
    en1, en2_len = draw(st.binary(max_size=8)), draw(st.integers(0, 16))
    outs = draw(st.lists(st.tuples(st.integers(0, 2**64 - 1), st.binary(max_size=60)), min_size=1, max_size=3))
    cb1, en1_hex, en2_len, cb2, signed = _build_split_coinbase(
        draw(st.binary(min_size=4, max_size=4)), pre, en1, en2_len, post,
        draw(st.binary(min_size=4, max_size=4)), outs, draw(st.binary(min_size=4, max_size=4)))
    return cb1, en1_hex, en2_len, cb2, sum(signed)


_out_value = st.one_of(
    st.sampled_from([0, 1, icm.MAX_MONEY_SATS - 1, icm.MAX_MONEY_SATS, icm.MAX_MONEY_SATS + 1,
                     2**63 - 1, 2**63, 2**64 - 1]),
    st.integers(0, 50 * 100_000_000),
    st.integers(0, icm.MAX_MONEY_SATS),
    st.integers(0, 2**64 - 1),
)


@st.composite
def coinbase_output_lists(draw):
    """Lists of raw unsigned 64-bit output values covering valid amounts, boundaries, signed negatives,
    sums exceeding MAX_MONEY_SATS, and cancelling negative+positive pairs whose sum is benign."""
    if draw(st.integers(0, 3)) == 0:
        # Mixed negative + positive outputs whose signed sum lands inside [0, 50 BTC].
        mag = draw(st.integers(1, 2**63 - 1))
        extra = draw(st.integers(0, min(50 * 100_000_000, 2**63 - 1 - mag)))
        raw_vals = [2**64 - mag, mag + extra]
        if draw(st.booleans()):
            raw_vals.reverse()
        return raw_vals
    return draw(st.lists(_out_value, min_size=1, max_size=4))


class PoolCoinbaseFuzz(unittest.TestCase):
    @FUZZ
    @given(pool_coinbases())
    def test_reassembled_coinbase_pays_its_outputs(self, cb):
        cb1, en1, en2_len, cb2, total = cb
        # Values are read as Bitcoin's signed 64-bit amounts: 2**63 and above come out negative (and such a coinbase
        # is invalid by consensus).
        self.assertEqual(icm.coinbase_total_output_sats(cb1, en1, en2_len, cb2), (total, en2_len))
        self.assertIsNotNone(ts.coinbase_payer(cb1, en1, en2_len, cb2))

    @FUZZ
    @given(coinbase_output_lists(), st.booleans(), st.integers(0, 2_000_000))
    @example([2**64 - 100, 100], False, 900_000)
    @example([2**64 - 100, 100], True, 900_000)
    @example([icm.MAX_MONEY_SATS], False, 900_000)
    @example([icm.MAX_MONEY_SATS + 1], False, 900_000)
    @example([icm.MAX_MONEY_SATS, 1], False, 900_000)
    @example([0], True, 900_000)
    def test_analyze_coinbases_enforces_output_bounds(self, raw_vals, empty, height):
        outs = [(v, b"\x51") for v in raw_vals]
        cb1, en1, en2_len, cb2, signed = _build_split_coinbase(
            b"\x01\x00\x00\x00", b"\x03\xa0\xbb\x0d", b"\xab" * 4, 4, b"/test", b"\xff" * 4, outs, b"\x00" * 4)
        template = {
            "pool_name": "PoolA", "height": height, "prev_hash": "11" * 32,
            "merkle_branches": [] if empty else ["33" * 32], "version": "20000000", "nbits": "17034219",
            "ntime": "66000000", "coinbase1": cb1, "coinbase2": cb2, "extranonce1": en1,
            "extranonce2_length": en2_len, "site": "s1", "replica": "a",
        }
        total = sum(signed)
        subsidy = icm.get_block_subsidy_sats(height)
        out_of_bounds = any(v < 0 or v > icm.MAX_MONEY_SATS for v in signed) or total > icm.MAX_MONEY_SATS
        should_flag = out_of_bounds or (empty and total > subsidy)
        flag, report = icm.analyze_coinbases([template], height, SILENT_LOG)
        self.assertIsNone(report)
        if should_flag:
            self.assertIsNotNone(flag)
            self.assertEqual(flag["key"], "invalid_coinbase_no_merkle")
            expected_reason = "out_of_bounds" if out_of_bounds else "over_subsidy"
            self.assertEqual(flag["details"]["offenders"],
                             [{"pool_name": "PoolA", "total_sats": total, "subsidy_sats": subsidy,
                               "reason": expected_reason}])
        else:
            self.assertIsNone(flag)

    @FUZZ
    @given(pool_coinbases(), st.binary(min_size=1, max_size=9))
    def test_bytes_after_the_coinbase_are_never_accepted_at_the_stored_length(self, cb, junk):
        cb1, en1, en2_len, cb2, _ = cb
        total, n = icm.coinbase_total_output_sats(cb1, en1, en2_len, cb2 + junk.hex())
        self.assertTrue(total is None or n != en2_len)

    @FUZZ
    @given(hexish, hexish, st.integers(-5, 40), hexish)
    def test_garbage_coinbase_never_raises(self, cb1, en1, en2_len, cb2):
        total, n = icm.coinbase_total_output_sats(cb1, en1, en2_len, cb2)
        self.assertTrue(total is None and n is None or n == en2_len or n in icm.EXTRANONCE2_LENGTHS)
        payer = ts.coinbase_payer(cb1, en1, en2_len, cb2)
        self.assertTrue(payer is None or isinstance(payer[0], str))

    @FUZZ
    @given(st.one_of(hexish, st.text(max_size=80), st.binary(max_size=60).map(bytes.hex)))
    def test_datum_tags_and_pool_tags_never_raise(self, script_hex):
        self.assertIsInstance(pid.datum_creator_fields(script_hex), dict)
        pools = {"1": {"name": "OCEAN", "tags": ["OCEAN"], "regexes": ["[a-z]+"]}}
        self.assertIsInstance(pid.identify_pool_from_data(pools, script_hex, []), dict)


if __name__ == "__main__":
    unittest.main()
