"""#243: stale blocks from the public stale-blocks dataset, validated before they're stored.

Fixtures (tests/fixtures/stale-blocks/) are real rows of github.com/bitcoin-data/stale-blocks (CC0 1.0,
doi:10.5281/zenodo.22667157): four rows of stale-blocks.csv (three with headers, one without) and two blocks/ files
(813210: one coinbase paying P2PKH outputs; 188175: nine transactions, for the merkle check).
"""
import os
import pathlib
import sys
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tests"))
import stale_import as si  # noqa: E402

FIX = pathlib.Path(__file__).resolve().parent / "fixtures" / "stale-blocks"
DATASET = si.read_dataset(str(FIX / "stale-blocks.csv"))
H813 = "000000000000000000021c9f203786c0adcd7ae9a68a25d5e430d2a3dba613d5"
PREV813 = "0000000000000000000387aabb95cecfc38d2a61b4e2590ae4cc77d267b70a05"   # its header's prev block
H188 = "000000000000025a11322ba47946066544f25573085c55b8244f3454db8abc27"
H974 = "000000000000000000005c1f917e558adf7d182c64a5f397241bbae68829be6c"
NOHEADER = "0000000000000000001bc87b3d85516a0b00bf873a43dbef986125c269c210d8"
# Real 3-block stale branch (heights 961,632–961,634) from github.com/bitcoin-data/stale-blocks (CC0 1.0)
H961632 = "0000000000000000000169eb6f811ddbd0daf343af7b62180cdb13e7c78dbc16"
H961633 = "0000000000000000000139eda19858a84b2ed80cb6056ba8449f0792d13d0968"
H961634 = "000000000000000000018a6d35606341c25087871c1743332ed0546f686c450c"
PREV961632 = "00000000000000000000807f9dc917442a67910426d79ebb2f8aa2149327ce8a"
BRANCH_961 = {
    H961632: {"hash": H961632, "height": 961632, "header": bytes.fromhex(
        "1000d6278ace279314a28a2fbb9ed7260491672a4417c99d7f8000000000000000000000"
        "9b527fba6703332cdb7ba0e442dc6c77cc197ecf5378a49812651f3d900140d49c8d776a3d350217d28d6bbf")},
    H961633: {"hash": H961633, "height": 961633, "header": bytes.fromhex(
        "10e00b2016bc8dc7e713db0c18627baf43f3dad0db1d816feb6901000000000000000000"
        "d3493b0dde87e1ce2e9212a97624cd855fe47f36a82c9793aa26701fe9f39d8f66a4776a3d35021701c486da")},
    H961634: {"hash": H961634, "height": 961634, "header": bytes.fromhex(
        "10a00a2068093dd192079f44a86b05b60cd82e4ba85898a1ed3901000000000000000000"
        "995ed821d73b185b2e70ee6ea0ae760aebbd0908c59bd94fce4b796bf85a236ea4047c6a3d350217861b9ab6")},
}
T0 = datetime(2023, 10, 21, 12, 0, tzinfo=timezone.utc)
OTHER = "00" * 4 + "11" * 28      # our best block at the stale block's height (a competitor)


def bin_path(h, bh):
    return FIX / "blocks" / f"{h}-{bh}.bin"


def candidate(bh, height, pools=2, *, nbits=None, has_full=False, pool_names=None, first_seen=T0):
    c = {"height": height, "block_hash": bh, "pools": pools, "first_seen": first_seen, "has_full": has_full}
    if nbits is not None:
        c["nbits"] = nbits
    if pool_names is not None:
        c["pool_names"] = list(pool_names)
    return c


def best_for(bh):
    """blocks_best around a dataset block: its parent at h - 1 and another block (same bits) at h."""
    e = DATASET[bh]
    hd = si.parse_header(e["header"])
    return {e["height"] - 1: [{"block_hash": hd["prev_hash"], "bits": None}],
            e["height"]: [{"block_hash": OTHER, "bits": hd["bits"]}]}


def tampered(header: bytes, offset: int, value: bytes) -> bytes:
    return header[:offset] + value + header[offset + len(value):]


class HeaderTests(unittest.TestCase):
    def test_dataset_rows(self):
        self.assertEqual(len(DATASET), 4)
        self.assertIsNone(DATASET[NOHEADER]["header"])
        self.assertEqual(DATASET[H813]["height"], 813210)

    def test_header_fields_in_display_order(self):
        hd = si.parse_header(DATASET[H813]["header"])
        self.assertEqual(hd["block_hash"], H813)
        self.assertEqual(hd["prev_hash"], PREV813)
        self.assertEqual((hd["bits"], hd["version"]), (0x17049CA9, 0x3FFFE000))

    def test_bits_target(self):
        self.assertEqual(si.bits_target(0x1D00FFFF), si.POW_LIMIT)
        self.assertEqual(si.bits_target(0x01003456), 0)
        self.assertEqual(si.bits_target(0x03123456), 0x123456)
        self.assertIsNone(si.bits_target(0x04923456))   # sign bit: negative
        self.assertIsNone(si.bits_target(0x1D000000))

    def test_real_headers_validate(self):
        for bh in (H813, H188, H974):
            e = DATASET[bh]
            hd, reason = si.validate(candidate(bh, e["height"] + 1), e, best_for(bh))
            self.assertIsNone(reason, bh)
            self.assertEqual(hd["block_hash"], bh)
            self.assertTrue(hd["difficulty_checked"])

    def test_difficulty_unchecked_when_our_block_has_no_bits(self):
        best = best_for(H813)
        best[813210][0]["bits"] = None
        hd, reason = si.validate(candidate(H813, 813211), DATASET[H813], best)
        self.assertIsNone(reason)
        self.assertFalse(hd["difficulty_checked"])

    def test_no_header(self):
        self.assertEqual(si.validate(candidate(NOHEADER, 527472), DATASET[NOHEADER], {})[1], "no_header")

    def test_hash_mismatch(self):
        e = DATASET[H813]
        # a header changed after the fact no longer hashes to the dataset's (and the templates') hash
        bad = dict(e, header=tampered(e["header"], 76, b"\x00\x00\x00\x00"))
        self.assertEqual(si.validate(candidate(H813, 813211), bad, best_for(H813))[1], "hash_mismatch")
        # the dataset's hash isn't the templates' prev_hash
        self.assertEqual(si.validate(candidate(H188, 813211), e, best_for(H813))[1], "hash_mismatch")
        self.assertEqual(si.validate(candidate(H813, 813211), dict(e, header=e["header"][:79]), {})[1], "bad_header")

    def test_pow(self):
        # bits made easier: hash, dataset hash and templates all agree, but the hash doesn't meet the target
        e = DATASET[H813]
        for bits in (0x17009CA9, 0x1D00FFFF, 0x207FFFFF):   # harder; difficulty 1; regtest (beyond the PoW limit)
            header = tampered(e["header"], 72, bits.to_bytes(4, "little"))
            bh = si.parse_header(header)["block_hash"]
            hd, reason = si.validate(candidate(bh, 813211), dict(e, hash=bh, header=header), best_for(H813))
            self.assertEqual(reason, "pow", hex(bits))

    def test_wrong_prev(self):
        best = best_for(H813)
        best[813209] = [{"block_hash": "00" * 32, "bits": None}]
        self.assertEqual(si.validate(candidate(H813, 813211), DATASET[H813], best)[1], "prev_mismatch")
        del best[813209]
        self.assertEqual(si.validate(candidate(H813, 813211), DATASET[H813], best)[1], "prev_mismatch")

    def test_wrong_height(self):
        e = DATASET[H813]
        self.assertEqual(si.validate(candidate(H813, 813212), e, best_for(H813))[1], "height_mismatch")
        self.assertEqual(si.validate(candidate(H813, 813211), dict(e, height=813211), best_for(H813))[1],
                         "height_mismatch")

    def test_bits_differ_from_our_block_at_that_height(self):
        best = best_for(H813)
        best[813210][0]["bits"] = 0x17049CAA
        self.assertEqual(si.validate(candidate(H813, 813211), DATASET[H813], best)[1], "bits_mismatch")

    def test_our_best_block_is_not_stale(self):
        best = best_for(H813)
        best[813210].append({"block_hash": H813, "bits": None})
        self.assertEqual(si.validate(candidate(H813, 813211), DATASET[H813], best)[1], "on_best_chain")


class FullBlockTests(unittest.TestCase):
    def fields(self, bh, raw=None, identify=None):
        e = DATASET[bh]
        hd = si.parse_header(e["header"])
        raw = raw if raw is not None else bin_path(e["height"], bh).read_bytes()
        return si.full_block_fields(raw, e["header"], hd["merkle_root"], identify)

    def test_one_coinbase_block(self):
        seen = []
        f = self.fields(H813, identify=lambda script, addrs: seen.append((script, addrs)) or {"id": 7, "name": "P"})
        self.assertEqual((f["tx_count"], f["size"], f["weight"]), (1, 456, 1824))
        self.assertTrue(f["coinbase_script_sig"].startswith("039a680c"))   # BIP34 height 813210
        self.assertEqual(len(f["coinbase_outputs"]), 5)
        # highest paid first, OP_RETURN outputs have no address
        self.assertEqual(seen[0][1], ["1KFHE7w8BhaENAswwryaoccDb6qcT6DbYY", "1K6KoYC69NnafWJ7YgtrpwJxBLiijWqwa6"])
        self.assertEqual(f["coinbase_outputs"][1], {"value_sat": 624999454, "address": "1KFHE7w8BhaENAswwryaoccDb6qcT6DbYY",
                                                    "script_pubkey": "76a914c825a1ecf2a6830c4401620c3a16f1995057c2ab88ac"})
        self.assertEqual(f["mining_pool"], {"id": 7, "name": "P"})

    def test_merkle_over_nine_transactions(self):
        f = self.fields(H188)
        self.assertEqual((f["tx_count"], f["size"], f["weight"]), (9, 2237, 8948))
        self.assertEqual(f["coinbase_outputs"][0]["address"], None)   # P2PK: no address
        self.assertEqual(f["mining_pool"], {"name": "Unknown", "id": "unknown"})

    def test_tampered_blocks_are_rejected(self):
        raw = bin_path(188175, H188).read_bytes()
        cases = {
            "merkle": raw[:-5] + bytes([raw[-5] ^ 1]) + raw[-4:],   # a byte of the last transaction
            "header": self.fields_raw_header(raw),
            "leftover": raw + b"\x00",
            "truncated": raw[:-1],
        }
        for name, bad in cases.items():
            with self.assertRaises(ValueError, msg=name):
                self.fields(H188, raw=bad)

    @staticmethod
    def fields_raw_header(raw):
        return raw[:76] + b"\x00\x00\x00\x00" + raw[80:]

    def test_segwit_transactions_are_split_and_weighed(self):
        # the 813210 coinbase plus a legacy transaction of block 188175 re-serialized with the segwit marker and a
        # witness per input: same txid, witness bytes count once in the weight
        blk188 = si.parse_block(bin_path(188175, H188).read_bytes())
        legacy = blk188["txs"][1]
        n_in = legacy[4]
        self.assertLess(n_in, 0xFD)
        witness = b"".join(b"\x02\x03abc\x01z" for _ in range(n_in))
        segwit = legacy[:4] + b"\x00\x01" + legacy[4:-4] + witness + legacy[-4:]
        coinbase = bin_path(813210, H813).read_bytes()[81:]
        blk = si.parse_block(b"\x00" * 80 + b"\x02" + coinbase + segwit)
        self.assertEqual(blk["txs"], [coinbase, segwit])
        self.assertEqual(blk["txids"][1], blk188["txids"][1])
        self.assertEqual(blk["weight"], 3 * (81 + len(coinbase) + len(legacy)) + blk["size"])


class AddressTests(unittest.TestCase):
    def test_bip_vectors(self):
        cases = {
            "76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac": "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
            "a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87": "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
            "0014751e76e8199196d454941c45d1b3a323f1433bd6": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
            "00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262":
                "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",
            "5120a60869f0dbcf1dc659c9cecbaf8050135ea9e8cdc487053f1dc6880949dc684c":
                "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
        }
        for spk, addr in cases.items():
            self.assertEqual(si.script_address(bytes.fromhex(spk)), addr)

    def test_non_standard_scripts_have_none(self):
        for spk in ("6a0401020304", "21" + "02" * 33 + "ac", "0015" + "00" * 21, ""):
            self.assertIsNone(si.script_address(bytes.fromhex(spk)))


class FakeStore:
    """The importer's store calls, in memory."""

    def __init__(self, candidates, best, lo=100_000, hi=980_000, stale=None, epoch_inputs=None, na_evidence=None):
        self.candidates, self.best, self.range = candidates, best, (lo, hi)
        self.rows, self.queries, self.parent_reads = {}, [], []
        self.stale = dict(stale or {})
        self.epoch_inputs = dict(epoch_inputs or {})
        self.na_evidence = dict(na_evidence or {})
        self.epoch_reads, self.na_reads = [], []

    def block_height_range(self):
        return self.range

    def unknown_parent_candidates(self, a, b):
        self.queries.append((a, b))
        return [c for c in self.candidates
                if a <= c["height"] <= b and c["block_hash"] not in self.rows and c["block_hash"] not in self.stale]

    def best_blocks_at(self, heights):
        return {h: self.best[h] for h in heights if h in self.best}

    def stale_blocks_at(self, heights):
        hs = set(heights)
        out = {}
        for bh, r in {**self.stale, **self.rows}.items():
            if r["height"] in hs and r.get("reorged_in_at") is None:
                out.setdefault(r["height"], []).append({"block_hash": bh, "fork_height": r["fork_height"]})
        return out

    def epoch_provider_inputs(self, epoch, epoch_blocks=2016):
        self.epoch_reads.append(epoch)
        return self.epoch_inputs.get(epoch)

    def never_appeared_evidence(self, height, block_hash, before_hash):
        self.na_reads.append((height, block_hash, before_hash))
        return self.na_evidence.get((height, block_hash), {"other_parents": [], "went_back": False})

    def blocks_or_stale_hashes(self, hashes):
        return {h for h in hashes if h in self.rows or h in self.stale or h in getattr(self, "known", ())}

    def templates_on_parent(self, height, block_hash):
        self.parent_reads.append((height, block_hash))
        c = [c for c in self.candidates if c["height"] == height and c["block_hash"] == block_hash]
        return {"pools": c[0]["pools"], "first_seen": c[0]["first_seen"]} if c else {"pools": 0, "first_seen": None}

    def insert_imported_stale_block(self, row):
        if row["block_hash"] in self.rows:
            return False
        self.rows[row["block_hash"]] = row
        return True


class RunTests(unittest.TestCase):
    def setUp(self):
        best = {}
        for bh in (H813, H188, H974):
            best.update(best_for(bh))
        self.btc_bits = 0x17023A04
        self.valid_unlisted = "0" * 19 + "1" * 45   # meets exact target 0x17023a04
        best[899_999] = [{"block_hash": "0" * 19 + "a" * 45, "bits": self.btc_bits}]
        best[900_000] = [{"block_hash": OTHER, "bits": self.btc_bits}]
        best[900_001] = [{"block_hash": OTHER, "bits": self.btc_bits}]
        epoch_900k = 900_001 // si.RETARGET_INTERVAL
        epoch_inputs = {
            epoch_900k: {
                "nodes": [
                    {"feed": "feed-a", "pool_id": 1, "sets": 10, "templates": 20},
                    {"feed": "feed-b", "pool_id": 2, "sets": 10, "templates": 20},
                ],
                "pairs": [],
            },
        }
        self.candidates = [
            candidate(H813, 813211, pools=3),
            candidate(H188, 188176, pools=1),                    # single pool, in the dataset: accepted
            candidate(H974, 974402, pools=2),                    # one height off: rejected
            candidate(NOHEADER, 527472, pools=2),                # in the dataset without a header: rejected
            candidate(self.valid_unlisted, 900_001, pools=2, nbits=self.btc_bits,
                      pool_names=["feed-a", "feed-b"]),          # valid PoW, 2 providers, not in dataset: reported
            candidate("cd" * 32, 900_002, pools=1, nbits=self.btc_bits,
                      pool_names=["feed-a"]),                    # invalid parent, not in dataset: filtered out
        ]
        self.store = FakeStore(self.candidates, best, epoch_inputs=epoch_inputs)

    def run_import(self, **kw):
        return si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, **kw)

    def test_summary_and_rows(self):
        s = self.run_import()
        self.assertEqual((s["candidates_multi_pool"], s["candidates_single_pool"]), (4, 2))
        self.assertEqual((s["in_dataset_multi_pool"], s["in_dataset_single_pool"]), (3, 1))
        self.assertEqual((s["validated"], s["stored"], s["full_blocks"], s["difficulty_unchecked"]), (2, 2, 2, 0))
        self.assertEqual(sorted((r["block_hash"], r["reason"]) for r in s["rejected"]),
                         sorted([(H974, "height_mismatch"), (NOHEADER, "no_header")]))
        expected_unlisted = [{"height": 900_000, "block_hash": self.valid_unlisted, "pools": 2,
                              "providers": 2, "has_full": False}]
        self.assertEqual(s["multi_pool_not_in_dataset"], expected_unlisted)
        self.assertEqual(s["unrecorded_not_in_dataset"], expected_unlisted)
        self.assertEqual(s["not_in_dataset_filtered"], {"invalid_parent": 1})
        row = self.store.rows[H813]
        self.assertEqual((row["height"], row["fork_height"], row["tip_hash"], row["prev_hash"]),
                         (813210, 813209, H813, PREV813))
        self.assertEqual(row["first_seen"], T0)
        self.assertEqual(row["bits"], 0x17049CA9)
        self.assertTrue(row["full_block"])
        self.assertEqual(row["tx_count"], 1)
        self.assertEqual(s["heights"], [100_001, 980_001])
        self.assertEqual(self.store.queries[0], (100_001, 150_000))   # chunked by height

    def test_a_block_only_vpn_connections_built_on_is_rejected_without_a_time(self):
        self.candidates[0]["first_seen"] = None    # only kind 'vpn' sources: no arrival time (store.py)
        s = self.run_import()
        self.assertIn((H813, "only VPN connections built on it: no arrival time"),
                      [(r["block_hash"], r["reason"]) for r in s["rejected"]])
        self.assertNotIn(H813, self.store.rows)

    def test_dry_run_stores_nothing(self):
        s = self.run_import(dry_run=True)
        self.assertEqual((s["validated"], s["stored"], len(self.store.rows)), (2, 0, 0))

    def test_idempotent(self):
        self.run_import()
        s = self.run_import()
        self.assertEqual((s["validated"], s["stored"], s["already_stored"]), (0, 0, 0))
        # a row that appears between the candidate read and the insert is left alone
        self.store.unknown_parent_candidates = lambda a, b: [c for c in self.candidates
                                                         if c["block_hash"] == H813 and a <= c["height"] <= b]
        s = self.run_import()
        self.assertEqual((s["stored"], s["already_stored"]), (0, 1))

    def test_a_bad_block_file_keeps_the_header(self):
        d = pathlib.Path(self._tmp())
        good = bin_path(813210, H813).read_bytes()
        (d / f"813210-{H813}.bin").write_bytes(good + b"\x00")
        s = si.run(self.store, DATASET, str(d), chunk=50_000)
        self.assertEqual((s["stored"], s["full_blocks"], len(s["full_block_rejected"])), (2, 0, 1))
        self.assertFalse(self.store.rows[H813]["full_block"])

    def test_height_bounds(self):
        s = self.run_import(from_height=813_000, to_height=813_500)
        self.assertEqual((s["heights"], s["stored"]), ([813_000, 813_500], 1))

    def _tmp(self):
        import tempfile
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True))
        return d


class ListedTests(unittest.TestCase):
    """#495: starting from the dataset (--listed), also blocks no collected template built on."""

    def setUp(self):
        best = {}
        for bh in (H813, H188, H974):
            best.update(best_for(bh))
        self.store = FakeStore([], best)            # no template built on any dataset block

    def test_off_by_default_nothing_is_stored(self):
        s = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000)
        self.assertEqual((s["candidates_listed"], s["stored"]), (0, 0))

    def test_unbuilt_blocks_are_checked_and_stored_without_a_time(self):
        s = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, listed=True)
        # 813210 and 188175 pass; 974400 is checked at its own height, so it passes too; 527471 has no header
        self.assertEqual((s["candidates_listed"], s["listed_built_on"]), (4, 0))
        self.assertEqual((s["validated"], s["stored"], s["full_blocks"]), (3, 3, 2))
        self.assertEqual([(r["block_hash"], r["reason"], r["pools"]) for r in s["rejected"]], [(NOHEADER, "no_header", 0)])
        self.assertEqual(self.store.queries, [])                                # no scan of every template
        self.assertEqual(sorted(self.store.parent_reads), sorted([(188176, H188), (527472, NOHEADER), (813211, H813),
                                                                  (974401, H974)]))
        row = self.store.rows[H813]
        self.assertIsNone(row["first_seen"])
        self.assertEqual((row["height"], row["fork_height"], row["prev_hash"], row["tx_count"]), (813210, 813209, PREV813, 1))
        again = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, listed=True)
        self.assertEqual((again["candidates_listed"], again["stored"]), (1, 0))  # only the headerless one is left

    def test_still_needs_our_chain(self):
        self.store.best = {}                       # no best block below it: the parent check fails
        s = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, listed=True)
        self.assertEqual(s["stored"], 0)
        self.assertEqual({r["reason"] for r in s["rejected"]}, {"prev_mismatch", "no_header"})

    def test_known_blocks_and_the_height_range_are_left_out(self):
        self.store.known = {H188}
        s = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, listed=True, from_height=800_000)
        self.assertEqual(s["candidates_listed"], 2)                           # 813210 and 974400
        self.assertEqual(sorted(self.store.rows), sorted([H813, H974]))

    def test_built_on_keeps_its_time_and_vpn_only_is_stored_without_one(self):
        self.store.candidates = [candidate(H813, 813211, pools=2), dict(candidate(H188, 188176, pools=1), first_seen=None)]
        s = si.run(self.store, DATASET, str(FIX / "blocks"), chunk=50_000, listed=True)
        self.assertEqual((s["candidates_listed"], s["listed_built_on"]), (4, 2))
        self.assertEqual(self.store.rows[H813]["first_seen"], T0)
        self.assertIsNone(self.store.rows[H188]["first_seen"])


def _synthetic_header(prev_hash: str, seed: int, bits: int = 0x207FFFFF):
    """Build a synthetic 80-byte header meeting `bits` (regtest target: ~2 hashes on average)."""
    target = si.bits_target(bits)
    prev = bytes.fromhex(prev_hash)[::-1]
    prefix = (0x20000000).to_bytes(4, "little", signed=True) + prev + b"\x11" * 32 + (1_700_000_000 + seed).to_bytes(4, "little") + bits.to_bytes(4, "little")
    for nonce in range(seed * 1000, seed * 1000 + 1000):
        raw = prefix + nonce.to_bytes(4, "little")
        bh = si.parse_header(raw)["block_hash"]
        if int(bh, 16) <= target:
            return bh, raw
    raise AssertionError("failed to find synthetic nonce")


class DeepBranchTests(unittest.TestCase):
    """#496: accept a stale parent (in stale_blocks or validated earlier in the same run)."""

    def setUp(self):
        bits = 0x1702353D
        self.best = {
            961631: [{"block_hash": PREV961632, "bits": 0x17023AD4}],
            961632: [{"block_hash": "00" * 4 + "22" * 28, "bits": bits}],
            961633: [{"block_hash": "00" * 4 + "33" * 28, "bits": bits}],
            961634: [{"block_hash": "00" * 4 + "44" * 28, "bits": bits}],
        }

    def test_real_multi_block_chain_in_one_run_listed(self):
        store = FakeStore([], self.best, lo=961600, hi=961650)
        s = si.run(store, BRANCH_961, listed=True)
        self.assertEqual((s["candidates_listed"], s["validated"], s["stored"], s["rejected"]), (3, 3, 3, []))
        for bh, h, prev in ((H961632, 961632, PREV961632), (H961633, 961633, H961632), (H961634, 961634, H961633)):
            r = store.rows[bh]
            self.assertEqual((r["height"], r["prev_hash"], r["fork_height"], r["tip_hash"]), (h, prev, 961631, H961634))
        # idempotent re-run
        again = si.run(store, BRANCH_961, listed=True)
        self.assertEqual((again["candidates_listed"], again["validated"], again["stored"]), (0, 0, 0))

    def test_real_multi_block_chain_unsorted_candidates(self):
        # Even if a store yields candidates out of height order, run() sorts by height so in-batch parents validate first.
        cands = [candidate(H961634, 961635, pools=1), candidate(H961632, 961633, pools=2), candidate(H961633, 961634, pools=1)]
        store = FakeStore(cands, self.best, lo=961600, hi=961650)
        s = si.run(store, BRANCH_961, chunk=100)
        self.assertEqual((s["validated"], s["stored"], s["rejected"]), (3, 3, []))
        self.assertEqual({bh: (r["fork_height"], r["tip_hash"]) for bh, r in store.rows.items()}, {
            H961632: (961631, H961634),
            H961633: (961631, H961634),
            H961634: (961631, H961634),
        })

    def test_parent_already_in_stale_blocks(self):
        existing = {H961632: {"height": 961632, "fork_height": 961631, "tip_hash": H961632}}
        store = FakeStore([], self.best, lo=961600, hi=961650, stale=existing)
        s = si.run(store, BRANCH_961, listed=True)
        self.assertEqual((s["candidates_listed"], s["validated"], s["stored"], s["rejected"]), (2, 2, 2, []))
        self.assertNotIn(H961632, store.rows)    # existing DB row left untouched
        for bh, h in ((H961633, 961633), (H961634, 961634)):
            self.assertEqual((store.rows[bh]["height"], store.rows[bh]["fork_height"], store.rows[bh]["tip_hash"]),
                             (h, 961631, H961634))

    def test_dry_run_validates_deep_branch_without_mutating_store(self):
        existing = {H961632: {"height": 961632, "fork_height": 961631, "tip_hash": H961632}}
        store = FakeStore([], self.best, lo=961600, hi=961650, stale=existing)
        dry = si.run(store, BRANCH_961, dry_run=True, listed=True)
        self.assertEqual((dry["validated"], dry["stored"], len(store.rows)), (2, 0, 0))
        self.assertEqual(store.stale_blocks_at([961632, 961633, 961634]),
                         {961632: [{"block_hash": H961632, "fork_height": 961631}]})

    def test_stale_parent_still_enforces_pow_and_bits(self):
        stale = {961632: [{"block_hash": H961632, "fork_height": 961631}]}
        e = BRANCH_961[H961633]
        # valid against stale parent
        hd, reason = si.validate(candidate(H961633, 961634), e, self.best, stale)
        self.assertIsNone(reason)
        self.assertEqual(hd["fork_height"], 961631)
        # bits mismatch still rejected
        bad_bits_best = dict(self.best)
        bad_bits_best[961633] = [{"block_hash": OTHER, "bits": 0x1702353E}]
        self.assertEqual(si.validate(candidate(H961633, 961634), e, bad_bits_best, stale)[1], "bits_mismatch")
        # invalid PoW still rejected
        bad_hdr = tampered(e["header"], 72, (0x1700353D).to_bytes(4, "little"))
        bad_bh = si.parse_header(bad_hdr)["block_hash"]
        self.assertEqual(
            si.validate(candidate(bad_bh, 961634), dict(e, hash=bad_bh, header=bad_hdr), self.best, stale)[1], "pow")

    def test_orphan_and_mismatched_stale_parent_rejected(self):
        # 961634 alone with no 961633 parent anywhere -> prev_mismatch
        self.assertEqual(si.validate(candidate(H961634, 961635), BRANCH_961[H961634], self.best, {})[1], "prev_mismatch")
        # parent hash exists in stale_blocks, but at the WRONG height -> prev_mismatch
        wrong_height = {961631: [{"block_hash": H961632, "fork_height": 961630}],
                        961633: [{"block_hash": H961632, "fork_height": 961631}]}
        self.assertEqual(si.validate(candidate(H961633, 961634), BRANCH_961[H961633], self.best, wrong_height)[1],
                         "prev_mismatch")
        # stale block at right height (961632), but DIFFERENT hash -> prev_mismatch
        wrong_hash = {961632: [{"block_hash": OTHER, "fork_height": 961631}]}
        self.assertEqual(si.validate(candidate(H961633, 961634), BRANCH_961[H961633], self.best, wrong_hash)[1],
                         "prev_mismatch")

    def test_reactivated_parent_uses_active_chain_fork_height(self):
        # If 961632 was reorged back onto the active chain, blocks_best has it and stale_blocks_at ignores it.
        best = dict(self.best)
        best[961632] = [{"block_hash": H961632, "bits": 0x1702353D}]
        stale_db = {H961632: {"height": 961632, "fork_height": 961631, "reorged_in_at": T0}}
        store = FakeStore([], best, lo=961600, hi=961650, stale=stale_db)
        s = si.run(store, {H961633: BRANCH_961[H961633]}, listed=True)
        self.assertEqual((s["validated"], s["stored"]), (1, 1))
        self.assertEqual(store.rows[H961633]["fork_height"], 961632)

    def test_vpn_rejected_parent_does_not_allow_child(self):
        cands = [dict(candidate(H961632, 961633, pools=1), first_seen=None), candidate(H961633, 961634, pools=1)]
        store = FakeStore(cands, self.best, lo=961600, hi=961650)
        s = si.run(store, BRANCH_961, chunk=100)
        self.assertEqual(s["stored"], 0)
        self.assertEqual([(r["block_hash"], r["reason"]) for r in s["rejected"]], [
            (H961632, "only VPN connections built on it: no arrival time"),
            (H961633, "prev_mismatch"),
        ])

    def test_multiple_branches_at_same_height_and_subfork_tips(self):
        # Synthetic easy-target headers to exercise branching topologies:
        #   active: 99 -> 100 -> 101 -> 102
        #   branch A (forks at 99):  A100 -> A101 -> A102
        #   sub-branch off A100:     A100 -> A101_side (shorter, tip = A101_side; A100 keeps deeper tip A102)
        #   branch B (forks at 100): B101 -> B102 (different fork_height at same heights 101–102, tip = B102)
        active99 = "00" * 31 + "01"
        active100 = "00" * 31 + "02"
        bits = 0x207FFFFF
        a100, ha100 = _synthetic_header(active99, 1, bits)
        a101, ha101 = _synthetic_header(a100, 2, bits)
        a102, ha102 = _synthetic_header(a101, 3, bits)
        a101s, ha101s = _synthetic_header(a100, 4, bits)
        b101, hb101 = _synthetic_header(active100, 5, bits)
        b102, hb102 = _synthetic_header(b101, 6, bits)
        ds = {
            a100: {"hash": a100, "height": 100, "header": ha100},
            a101: {"hash": a101, "height": 101, "header": ha101},
            a102: {"hash": a102, "height": 102, "header": ha102},
            a101s: {"hash": a101s, "height": 101, "header": ha101s},
            b101: {"hash": b101, "height": 101, "header": hb101},
            b102: {"hash": b102, "height": 102, "header": hb102},
        }
        best = {
            99: [{"block_hash": active99, "bits": bits}],
            100: [{"block_hash": active100, "bits": bits}],
            101: [{"block_hash": "fe" * 32, "bits": bits}],
            102: [{"block_hash": "fd" * 32, "bits": bits}],
        }
        store = FakeStore([], best, lo=98, hi=105)
        with mock.patch.object(si, "POW_LIMIT", (1 << 256) - 1):
            s = si.run(store, ds, listed=True)
        self.assertEqual((s["validated"], s["stored"], s["rejected"]), (6, 6, []))
        self.assertEqual({bh: (r["fork_height"], r["tip_hash"]) for bh, r in store.rows.items()}, {
            a100: (99, a102),
            a101: (99, a102),
            a102: (99, a102),
            a101s: (99, a101s),
            b101: (100, b102),
            b102: (100, b102),
        })

    def test_fetch_failure_on_parent_defers_descendants_until_retry(self):
        # If 961633 hits a transient BlockFetchFailed, it is not added to stale: 961634 is not stored with a dangling
        # prev_hash in this run. On the next run when 961633 succeeds, both 961633 and 961634 store together with
        # matching fork_height and tip_hash.
        def read_block(height, bh):
            if bh == H961633:
                raise si.BlockFetchFailed("timeout")
            return None

        store = FakeStore([], self.best, lo=961600, hi=961650)
        s = si.run(store, BRANCH_961, listed=True, read_block=read_block)
        self.assertEqual((s["validated"], s["stored"], [x["block_hash"] for x in s["block_fetch_failed"]]),
                         (2, 1, [H961633]))
        self.assertEqual([(r["block_hash"], r["reason"]) for r in s["rejected"]], [(H961634, "prev_mismatch")])
        self.assertEqual(list(store.rows), [H961632])
        self.assertEqual((store.rows[H961632]["fork_height"], store.rows[H961632]["tip_hash"]), (961631, H961632))
        # Next run retries 961633 (succeeding) and picks up 961634 together
        retry = si.run(store, BRANCH_961, listed=True)
        self.assertEqual((retry["candidates_listed"], retry["validated"], retry["stored"], retry["rejected"]),
                         (2, 2, 2, []))
        for bh in (H961633, H961634):
            self.assertEqual((store.rows[bh]["fork_height"], store.rows[bh]["tip_hash"]), (961631, H961634))


class FetchTests(unittest.TestCase):
    """--fetch: the dataset over HTTPS, the block file of a validated block only."""

    def setUp(self):
        best = {}
        for bh in (H813, H188, H974):
            best.update(best_for(bh))
        self.store = FakeStore([], best)
        self.urls = []

    def get(self, url, max_bytes):
        self.urls.append(url)
        name = url[len("https://x/"):]
        path = FIX / name
        if name == "blocks/188175-" + H188 + ".bin":
            raise OSError("connection reset")
        return path.read_bytes() if path.is_file() else None

    def test_csv_and_only_the_blocks_needed(self):
        dataset = si.fetch_dataset("https://x/", self.get)
        self.assertEqual(dataset, DATASET)
        s = si.run(self.store, dataset, chunk=50_000, listed=True, read_block=si.block_fetcher("https://x/", self.get))
        # 813210: full block; 974400: no file (header only); 188175: a failed fetch skips it until the next run
        self.assertEqual((s["stored"], s["full_blocks"]), (2, 1))
        self.assertEqual([b["block_hash"] for b in s["block_fetch_failed"]], [H188])
        self.assertNotIn(H188, self.store.rows)
        self.assertTrue(self.store.rows[H813]["full_block"])
        self.assertFalse(self.store.rows[H974]["full_block"])
        self.assertEqual(sorted(u.rsplit("/", 1)[1].split("-")[0] for u in self.urls[1:]), ["188175", "813210", "974400"])

    def test_a_missing_csv_fails(self):
        with self.assertRaises(RuntimeError):
            si.fetch_dataset("https://nowhere/", lambda url, n: None)

    def test_http_get_limits_the_size(self):
        import http.server
        import threading

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/missing":
                    self.send_error(404)
                    return
                if self.path == "/error":
                    self.send_error(500)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"x" * 100)

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        base = f"http://127.0.0.1:{srv.server_port}"
        self.assertEqual(si.http_get(base + "/ok", 100), b"x" * 100)
        self.assertIsNone(si.http_get(base + "/missing", 100))
        with self.assertRaises(ValueError):
            si.http_get(base + "/ok", 99)
        import urllib.error
        with self.assertRaises(urllib.error.HTTPError):
            si.http_get(base + "/error", 100)


class CoinbaseFillStore:
    """stale_blocks_missing_coinbase + the coinbase fill's store methods."""
    def __init__(self, rows):
        self.rows, self.filled, self.headers, self.stale_filled = rows, [], [], []

    def stale_blocks_missing_coinbase(self):
        return [dict(r) for r in self.rows]

    def fill_block_coinbase(self, docs):
        self.filled += docs

    def fill_block_headers(self, docs):
        self.headers += docs

    def fill_stale_coinbase(self, docs):
        self.stale_filled += docs


def missing_row(bh, txid=None):
    e = DATASET[bh]
    return {"block_hash": bh, "height": e["height"], "merkle_root": si.parse_header(e["header"])["merkle_root"],
            "coinbase_txid": txid}


class CoinbaseFillTests(unittest.TestCase):
    """#339: coinbase data for stale blocks our node saw, from the dataset's block files."""

    def test_filled_from_the_block_file_and_self_checked(self):
        store = CoinbaseFillStore([missing_row(H813), missing_row(H188)])
        s = si.fill_coinbase(store, str(FIX / "blocks"))
        self.assertEqual((s["missing"], [r["block_hash"] for r in s["filled"]], s["not_in_dataset"], s["failed"]),
                         (2, [H813, H188], [], []))
        blk = si.parse_block(bin_path(188175, H188).read_bytes())
        doc = store.filled[1]
        self.assertEqual(doc["coinbase_txid"], blk["txids"][0][::-1].hex())
        self.assertEqual(doc["coinbase_tx"], blk["coinbase"].hex())
        branches = bytes.fromhex(doc["merkle_branches"])
        self.assertEqual(len(branches), 4 * 32)                           # nine transactions: four levels
        self.assertEqual(si.fold(blk["txids"][0], [branches[i:i + 32] for i in range(0, len(branches), 32)])[::-1].hex(),
                         missing_row(H188)["merkle_root"])
        self.assertEqual(store.headers[1], {"block_hash": H188, "size": 2237, "weight": 8948, "transactions": 9})
        self.assertEqual(store.headers[0], {"block_hash": H813, "size": 456, "weight": 1824, "transactions": 1})
        self.assertEqual(store.stale_filled, store.filled)

    def test_full_block_fields_includes_verified_branches_and_coinbase(self):
        """#463: full_block_fields stores merkle_branches, coinbase_txid, coinbase_tx on import."""
        for bh, expected_levels in ((H813, 0), (H188, 4)):
            e = DATASET[bh]
            hd = si.parse_header(e["header"])
            raw = bin_path(e["height"], bh).read_bytes()
            blk = si.parse_block(raw)
            f = si.full_block_fields(raw, e["header"], hd["merkle_root"], None)
            self.assertEqual(len(bytes.fromhex(f["merkle_branches"])), expected_levels * 32)
            self.assertEqual(f["coinbase_txid"], blk["txids"][0][::-1].hex())
            self.assertEqual(f["coinbase_tx"], blk["coinbase"].hex())

    def test_fill_coinbase_with_fetch_reader_and_transient_error(self):
        """#463: fill_coinbase accepts a custom read_block (used by --coinbase-fill --fetch) and reports fetch errors."""
        def reader(height, bh):
            if bh == H188:
                raise si.BlockFetchFailed("503 temporary")
            return bin_path(height, bh).read_bytes() if bh == H813 else None

        store = CoinbaseFillStore([missing_row(H813), missing_row(H188)])
        s = si.fill_coinbase(store, read_block=reader)
        self.assertEqual([r["block_hash"] for r in s["filled"]], [H813])
        self.assertEqual([r["block_hash"] for r in s["block_fetch_failed"]], [H188])
        self.assertEqual(len(store.stale_filled), 1)

    def test_dry_run_stores_nothing(self):
        store = CoinbaseFillStore([missing_row(H813)])
        s = si.fill_coinbase(store, str(FIX / "blocks"), dry_run=True)
        self.assertEqual((len(s["filled"]), store.filled, store.headers), (1, [], []))

    def test_every_block_is_reported_and_only_checked_ones_stored(self):
        d = pathlib.Path(self._tmp())
        raw = bin_path(188175, H188).read_bytes()
        (d / f"188175-{H188}.bin").write_bytes(raw[:-5] + bytes([raw[-5] ^ 1]) + raw[-4:])   # breaks the merkle fold
        (d / f"813210-{H813}.bin").write_bytes(bin_path(813210, H813).read_bytes())
        wrong_root = dict(missing_row(H813), block_hash=H813)
        rows = [missing_row(H188),                                          # tampered file
                dict(missing_row(H813), coinbase_txid="ab" * 32),           # a stored txid that differs
                {"block_hash": H974, "height": 974000, "merkle_root": "00" * 32, "coinbase_txid": None},  # no file
                dict(wrong_root, merkle_root="00" * 32),                    # stored merkle root differs
                dict(missing_row(H813), merkle_root=None)]                  # nothing to check against
        store = CoinbaseFillStore(rows)
        s = si.fill_coinbase(store, str(d))
        self.assertEqual((s["missing"], s["filled"], s["not_in_dataset"]),
                         (5, [], [{"height": 974000, "block_hash": H974}]))
        self.assertEqual([r["reason"] for r in s["failed"]],
                         ["the transactions don't fold to the header's merkle root", "the coinbase txid isn't the stored one",
                          "the transactions don't fold to the header's merkle root",
                          "no stored merkle root to check against"])
        self.assertEqual((store.filled, store.headers), ([], []))

    def test_a_file_under_the_wrong_name_fails_the_hash_check(self):
        d = pathlib.Path(self._tmp())
        (d / f"813210-{OTHER}.bin").write_bytes(bin_path(813210, H813).read_bytes())
        row = dict(missing_row(H813), block_hash=OTHER)
        s = si.fill_coinbase(CoinbaseFillStore([row]), str(d))
        self.assertEqual([r["reason"] for r in s["failed"]], ["the block's header doesn't hash to the stored block hash"])

    def test_cli_arguments(self):
        import contextlib
        import io
        for args in (["--coinbase-fill"], [], ["--fetch", "--csv", "x"], ["--fetch", "--recent", "0"],
                     ["--fetch", "--recent", "5", "--from-height", "1"]):   # no --blocks-dir; no --csv; bad mixes
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                si.main(args)

    def _tmp(self):
        import tempfile
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True))
        return d


class UnlistedCandidateTests(unittest.TestCase):
    """#547: exact Bitcoin nbits, exact PoW target, never_appeared exclusion, and provider/full-template rules."""

    BTC_BITS = 0x17023A04                                  # target = 0x000000000000000000023a04...
    OTHER_BITS = 0x180FFFFF                                # easier other-chain nbits
    VALID_HASH = "0" * 19 + "1" * 45                       # <= target(BTC_BITS)
    VALID_HASH_2 = "0" * 19 + "20" + "0" * 43              # <= target(BTC_BITS)
    HIGH_ZERO_FAIL = "0" * 19 + "f" * 45                   # 19 leading hex zeros, but > target(BTC_BITS)!
    PHANTOM_HASH = "ff" * 32                               # non-block phantom parent
    CANON_PREV = "0" * 19 + "0a" + "0" * 43
    CANON_BEFORE = "0" * 19 + "0b" + "0" * 43

    def _epoch_inputs(self):
        # feed-a and feed-b share one template provider (shared/min = 8/10 = 0.80 >= 0.80);
        # feed-c is a separate provider (shared/min = 7/10 = 0.70 < 0.80);
        # feed-tiny has < 5 sets so its provider is unmapped.
        return {
            "nodes": [
                {"feed": "feed-a", "pool_id": 1, "sets": 10, "templates": 20},
                {"feed": "feed-b", "pool_id": 2, "sets": 10, "templates": 20},
                {"feed": "feed-c", "pool_id": 3, "sets": 10, "templates": 20},
                {"feed": "feed-tiny", "pool_id": 4, "sets": 4, "templates": 8},
            ],
            "pairs": [
                {"feed_a": "feed-a", "pool_a": 1, "feed_b": "feed-b", "pool_b": 2, "shared": 8},
                {"feed_a": "feed-a", "pool_a": 1, "feed_b": "feed-c", "pool_b": 3, "shared": 7},
            ],
        }

    def test_meets_pow_uses_exact_target_never_leading_zeros(self):
        self.assertTrue(si.meets_pow(self.VALID_HASH, self.BTC_BITS))
        # 19 leading zeros, yet top non-zero nibble exceeds target(0x17023a04)
        self.assertFalse(si.meets_pow(self.HIGH_ZERO_FAIL, self.BTC_BITS))
        # Exact target boundary: target passes, target + 1 fails
        t = si.bits_target(self.BTC_BITS)
        self.assertTrue(si.meets_pow(f"{t:064x}", self.BTC_BITS))
        self.assertFalse(si.meets_pow(f"{t + 1:064x}", self.BTC_BITS))
        # Targets easier than mainnet POW_LIMIT are rejected
        self.assertFalse(si.meets_pow("00" * 32, 0x207FFFFF))
        self.assertFalse(si.meets_pow("00" * 32, 0x1E00FFFF))
        self.assertFalse(si.meets_pow(self.PHANTOM_HASH, self.BTC_BITS))

    def test_group_epoch_providers_thresholds_and_unmapped(self):
        feed_of = si.group_epoch_providers(self._epoch_inputs()["nodes"], self._epoch_inputs()["pairs"])
        self.assertEqual(feed_of["feed-a"], feed_of["feed-b"])           # 8/10 = 0.80 -> same provider
        self.assertNotEqual(feed_of["feed-a"], feed_of["feed-c"])        # 7/10 = 0.70 -> distinct providers
        self.assertNotIn("feed-tiny", feed_of)                           # 4 < 5 sets -> unmapped
        self.assertEqual(si.count_feed_providers(["feed-a", "feed-b"], feed_of), 1)
        self.assertEqual(si.count_feed_providers(["feed-a", "feed-c"], feed_of), 2)
        self.assertEqual(si.count_feed_providers(["feed-a", "feed-tiny"], feed_of), 1)
        self.assertIsNone(si.count_feed_providers(["feed-a", "feed-c"], None))
        # Exact 0.79 boundary stays separate (79 / 100 < 0.80)
        sep = si.group_epoch_providers(
            [{"feed": "x", "pool_id": 1, "sets": 100, "templates": 100},
             {"feed": "y", "pool_id": 2, "sets": 100, "templates": 100}],
            [{"feed_a": "x", "pool_a": 1, "feed_b": "y", "pool_b": 2, "shared": 79}],
        )
        self.assertNotEqual(sep["x"], sep["y"])

    def test_retarget_height_compares_nbits_at_h_and_pow_at_h_minus_1(self):
        h = 2016 * 450                                     # retarget height
        old_bits = 0x17049CA9                              # easier old epoch
        new_bits = 0x17023A04                              # harder new epoch
        # Hash meets old_bits (h - 1), does NOT meet new_bits (h)
        h_hash = "0" * 19 + "3" * 45
        self.assertTrue(si.meets_pow(h_hash, old_bits))
        self.assertFalse(si.meets_pow(h_hash, new_bits))
        best = {
            h - 1: [{"block_hash": self.CANON_PREV, "bits": old_bits}],
            h: [{"block_hash": OTHER, "bits": new_bits}],
        }
        c_ok = candidate(h_hash, h, pools=2, nbits=new_bits, has_full=True)
        self.assertEqual(si.classify_unlisted_candidate(c_ok, best, providers=2), (True, "accepted"))
        # Templates sending old_bits at a retarget height fail bitcoin_difficulty -> other_chain
        c_wrong = candidate(h_hash, h, pools=2, nbits=old_bits, has_full=True)
        self.assertEqual(si.classify_unlisted_candidate(c_wrong, best, providers=2), (False, "other_chain"))

    def test_run_filters_invalid_other_chain_never_appeared_single_provider_and_keeps_valid(self):
        h = 900_001
        epoch = h // si.RETARGET_INTERVAL
        best = {
            h - 2: [{"block_hash": self.CANON_BEFORE, "bits": self.BTC_BITS}],
            h - 1: [{"block_hash": self.CANON_PREV, "bits": self.BTC_BITS}],
            h: [{"block_hash": OTHER, "bits": self.BTC_BITS}],
        }
        other_chain_lucky = "0" * 19 + "01" + "0" * 43     # meets BTC target by chance, but non-BTC nbits!
        na_hash = "0" * 19 + "02" + "0" * 43               # valid PoW, 2 providers, empty-only, never_appeared
        sp_empty_hash = "0" * 19 + "03" + "0" * 43         # valid PoW, 2 pools / 1 provider, empty-only
        sp_full_hash = "0" * 19 + "04" + "0" * 43          # valid PoW, 2 pools / 1 provider, full template
        solo_full_hash = "0" * 19 + "05" + "0" * 43        # valid PoW, 1 pool, full template
        mp_valid_hash = "0" * 19 + "06" + "0" * 43         # valid PoW, 2 providers, empty-only, rival < 10 s

        cands = [
            # 1. Invalid phantom parent (2 providers, Bitcoin nbits) -> invalid_parent
            candidate(self.PHANTOM_HASH, h, pools=2, nbits=self.BTC_BITS, pool_names=["feed-a", "feed-c"]),
            # 2. High leading-zero hash failing exact target (2 providers) -> invalid_parent
            candidate(self.HIGH_ZERO_FAIL, h, pools=2, nbits=self.BTC_BITS, pool_names=["feed-a", "feed-c"]),
            # 3. Other-chain high-leading-zero block meeting BTC target by chance -> other_chain (nbits checked first)
            candidate(other_chain_lucky, h, pools=2, nbits=self.OTHER_BITS, has_full=True,
                      pool_names=["feed-a", "feed-c"]),
            # 4. never_appeared episode (2 providers, empty-only, head start >= 10 s, went back) -> never_appeared
            candidate(na_hash, h, pools=2, nbits=self.BTC_BITS, has_full=False, pool_names=["feed-a", "feed-c"]),
            # 5. Single-provider multi-pool cluster (empty-only, rival < 10 s) -> single_provider_only
            candidate(sp_empty_hash, h, pools=2, nbits=self.BTC_BITS, has_full=False, pool_names=["feed-a", "feed-b"]),
            # 6. Single-provider multi-pool cluster WITH full non-empty template -> accepted (both lists)
            candidate(sp_full_hash, h, pools=2, nbits=self.BTC_BITS, has_full=True, pool_names=["feed-a", "feed-b"]),
            # 7. Single-pool WITH full non-empty template -> accepted in unrecorded_not_in_dataset only
            candidate(solo_full_hash, h, pools=1, nbits=self.BTC_BITS, has_full=True, pool_names=["feed-a"]),
            # 8. Multi-provider valid-PoW empty-only candidate (rival at 9,999 ms -> not never_appeared) -> accepted
            candidate(mp_valid_hash, h, pools=2, nbits=self.BTC_BITS, has_full=False, pool_names=["feed-a", "feed-c"]),
        ]
        na_ev = {
            (h, na_hash): {
                # other-chain parent at +1 s must be ignored as a rival; real canonical rival at exactly +10 s
                "other_parents": [
                    {"block_hash": other_chain_lucky, "first_seen": T0 + timedelta(seconds=1), "nbits": self.OTHER_BITS},
                    {"block_hash": self.CANON_PREV, "first_seen": T0 + timedelta(milliseconds=10_000), "nbits": self.BTC_BITS},
                ],
                "went_back": True,
            },
            (h, sp_empty_hash): {
                "other_parents": [{"block_hash": self.CANON_PREV, "first_seen": T0 + timedelta(seconds=2), "nbits": self.BTC_BITS}],
                "went_back": True,
            },
            (h, mp_valid_hash): {
                # 9,999 ms < 10,000 ms boundary -> NOT never_appeared
                "other_parents": [{"block_hash": self.CANON_PREV, "first_seen": T0 + timedelta(milliseconds=9_999), "nbits": self.BTC_BITS}],
                "went_back": True,
            },
        }
        store = FakeStore(cands, best, lo=h - 10, hi=h + 10, epoch_inputs={epoch: self._epoch_inputs()}, na_evidence=na_ev)
        s = si.run(store, {}, from_height=h, to_height=h)

        self.assertEqual(s["not_in_dataset_filtered"], {
            "invalid_parent": 2,
            "other_chain": 1,
            "never_appeared": 1,
            "single_provider_only": 1,
        })
        self.assertEqual(s["multi_pool_not_in_dataset"], [
            {"height": h - 1, "block_hash": sp_full_hash, "pools": 2, "providers": 1, "has_full": True},
            {"height": h - 1, "block_hash": mp_valid_hash, "pools": 2, "providers": 2, "has_full": False},
        ])
        self.assertEqual(s["unrecorded_not_in_dataset"], [
            {"height": h - 1, "block_hash": sp_full_hash, "pools": 2, "providers": 1, "has_full": True},
            {"height": h - 1, "block_hash": solo_full_hash, "pools": 1, "providers": 1, "has_full": True},
            {"height": h - 1, "block_hash": mp_valid_hash, "pools": 2, "providers": 2, "has_full": False},
        ])
        # Never-appeared query ran only for empty-only PoW candidates (not phantom, high-zero-fail, other-chain, or full)
        self.assertEqual([bh for _, bh, _ in store.na_reads], [na_hash, sp_empty_hash, mp_valid_hash])
        # Epoch provider inputs were cached (read once across all candidates in the epoch)
        self.assertEqual(store.epoch_reads, [epoch])

    def test_never_appeared_requires_went_back_and_no_full_templates(self):
        h = 900_001
        best = {h - 1: [{"block_hash": self.CANON_PREV, "bits": self.BTC_BITS}]}
        c_empty = candidate(self.VALID_HASH, h, pools=2, nbits=self.BTC_BITS, has_full=False)
        ev_no_back = {"other_parents": [{"block_hash": self.CANON_PREV, "first_seen": T0 + timedelta(seconds=30), "nbits": self.BTC_BITS}],
                      "went_back": False}
        self.assertFalse(si.is_never_appeared(c_empty, best, {}, ev_no_back))
        ev_no_rival = {"other_parents": [], "went_back": True}
        self.assertTrue(si.is_never_appeared(c_empty, best, {}, ev_no_rival))
        c_full = candidate(self.VALID_HASH, h, pools=2, nbits=self.BTC_BITS, has_full=True)
        self.assertFalse(si.is_never_appeared(c_full, best, {}, ev_no_rival))


@unittest.skipUnless(os.getenv("PG_TEST_HOST"), "set PG_TEST_HOST etc. to run against a migrated Postgres")
class PostgresImportTests(unittest.TestCase):
    """Against a real, migrated database: seeded as the owner, imported as a user in the stratum_backend role."""

    @classmethod
    def setUpClass(cls):
        import psycopg
        from main_harness import load_store_module
        cls.psycopg = psycopg
        cls.store = load_store_module().PostgresStore(dict(
            host=os.environ["PG_TEST_HOST"], port=int(os.getenv("PG_TEST_PORT", "5432")),
            dbname=os.getenv("PG_TEST_DATABASE", "stratum"), user=os.environ["PG_TEST_USER"],
            password=os.environ["PG_TEST_PASSWORD"], sslmode="disable"))
        cls.admin = os.environ["PG_TEST_ADMIN_DSN"]
        cls.tag = f"si{int(time.time()) % 100000}"

    def setUp(self):
        hd = si.parse_header(DATASET[H813]["header"])
        self.block_time = datetime.fromtimestamp(hd["time"], timezone.utc)
        with self.psycopg.connect(self.admin) as c:
            self._cleanup(c)
            # our best chain: the stale block's parent at 813209 and its competitor at 813210 (same bits)
            c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, bits) VALUES "
                      "(%s, 813209, %s, %s, '\\x00', %s), (%s, 813210, %s, %s, '\\x00', %s)",
                      (bytes.fromhex(PREV813), self.block_time - timedelta(minutes=10),
                       self.block_time - timedelta(minutes=10), hd["bits"], bytes.fromhex(OTHER), self.block_time,
                       self.block_time + timedelta(seconds=20), hd["bits"]))
            ids = [c.execute("INSERT INTO sources (name, site) VALUES (%s, 'si') RETURNING id", (f"{self.tag}-{p}",))
                   .fetchone()[0] for p in ("p1", "p2")]
            stratum_prev = c.execute("SELECT stratum_prev_hash_to_block_hash(%s)", (bytes.fromhex(H813),)).fetchone()[0]
            # p1 first at +5 s, p2 at +3 s and +9 s: first evidence at +3 s
            for src, secs in ((ids[0], 5), (ids[1], 3), (ids[1], 9)):
                c.execute("INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2,"
                          " merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)"
                          " VALUES (%s, %s, 813211, %s, %s, '\\x01', '\\x02', '', 536870912, 1, %s, true, '\\x03', 8)",
                          (self.block_time + timedelta(seconds=secs), src, f"j{secs}", stratum_prev, secs))
        self.addCleanup(self._cleanup_now)

    def _cleanup(self, c):
        c.execute("DELETE FROM stale_blocks WHERE block_hash = ANY(%s)",
                  ([bytes.fromhex(h) for h in (H813, H961632, H961633, H961634)],))
        c.execute("DELETE FROM blocks WHERE height BETWEEN 813209 AND 813210"
                  " OR height BETWEEN 961631 AND 961634 OR height BETWEEN 907198 AND 907205")
        c.execute("DELETE FROM templates WHERE height = 813211 OR height BETWEEN 907199 AND 907206")
        c.execute("DELETE FROM template_set_pairs WHERE height BETWEEN 907200 AND 907205")
        c.execute("DELETE FROM template_set_feeds WHERE height BETWEEN 907200 AND 907205")
        c.execute("DELETE FROM template_set_heights WHERE height BETWEEN 907200 AND 907205")
        c.execute("DELETE FROM sources WHERE site = 'si'")

    def _cleanup_now(self):
        with self.psycopg.connect(self.admin) as c:
            self._cleanup(c)

    def test_import_stores_the_row_and_bitcoin_parents_knows_it(self):
        identify = lambda script, addrs: {"id": 77, "name": "Synthetic"}   # noqa: E731
        dry = si.run(self.store, DATASET, str(FIX / "blocks"), dry_run=True, from_height=813211, to_height=813211,
                     identify=identify)
        self.assertEqual((dry["candidates_multi_pool"], dry["validated"], dry["stored"]), (1, 1, 0))
        s = si.run(self.store, DATASET, str(FIX / "blocks"), from_height=813211, to_height=813211, identify=identify)
        self.assertEqual((s["candidates_multi_pool"], s["in_dataset_multi_pool"], s["validated"], s["stored"],
                          s["full_blocks"], s["rejected"]), (1, 1, 1, 1, 1, []))
        with self.psycopg.connect(self.admin) as c:
            row = c.execute(
                "SELECT height, encode(prev_hash, 'hex'), header_source, chaintip_status, last_status, "
                "encode(tip_hash, 'hex'), fork_height, first_seen, was_active, reorg_id, full_block, tx_count, size, "
                "weight, pool_id, mining_pool->>'name', bits, version FROM stale_blocks WHERE block_hash = %s",
                (bytes.fromhex(H813),)).fetchone()
            self.assertEqual(row, (813210, PREV813, "bitcoin-data/stale-blocks", "not-in-node", "not-in-node", H813,
                                   813209, self.block_time + timedelta(seconds=3), False, None, True, 1, 456, 1824, 77,
                                   "Synthetic", 0x17049CA9, 0x3FFFE000))
            self.assertEqual(c.execute("SELECT source FROM bitcoin_parents WHERE block_hash = %s",
                                       (bytes.fromhex(H813),)).fetchall(), [("stale_blocks",)])
        # the stale-tip read (as the backend role) sees both pools on a recorded stale block with no reorg
        tips = self.store._run(lambda c: c.execute(
            "SELECT pool, tip, encode(stale_block_hash, 'hex'), reorg_id, stale_was_active, templates "
            "FROM stale_tip_templates(813211, 813211) ORDER BY pool").fetchall())
        self.assertEqual(tips, [(f"{self.tag}-p1", "stale", H813, None, False, 1),
                                (f"{self.tag}-p2", "stale", H813, None, False, 2)])
        # again: nothing left to import, the row untouched
        again = si.run(self.store, DATASET, str(FIX / "blocks"), from_height=813211, to_height=813211)
        self.assertEqual((again["candidates_multi_pool"], again["stored"]), (0, 0))
        self.assertFalse(self.store.insert_imported_stale_block(dict(
            si.parse_header(DATASET[H813]["header"]), height=813210, block_time=self.block_time, tip_hash=H813,
            fork_height=813209, first_seen=self.block_time)))

    def test_listed_block_is_stored_without_a_time(self):
        """#495: with --listed the block is found from the dataset; without templates on it, first_seen NULL."""
        # with the seeded templates on it: their evidence (2 pools, first at +3 s), read for that one parent
        self.assertEqual(self.store.templates_on_parent(813211, H813),
                         {"pools": 2, "first_seen": self.block_time + timedelta(seconds=3)})
        self.assertEqual(self.store.templates_on_parent(813211, OTHER), {"pools": 0, "first_seen": None})
        dry = si.run(self.store, DATASET, str(FIX / "blocks"), dry_run=True, from_height=813211, to_height=813211,
                     listed=True)
        self.assertEqual((dry["candidates_listed"], dry["listed_built_on"], dry["validated"]), (1, 1, 1))
        with self.psycopg.connect(self.admin) as c:
            c.execute("DELETE FROM templates WHERE height = 813211")
        self.assertEqual(self.store.blocks_or_stale_hashes([H813, PREV813, OTHER]), {PREV813, OTHER})
        off = si.run(self.store, DATASET, str(FIX / "blocks"), from_height=813211, to_height=813211)
        self.assertEqual((off["candidates_multi_pool"], off["candidates_listed"], off["stored"]), (0, 0, 0))
        s = si.run(self.store, DATASET, str(FIX / "blocks"), from_height=813211, to_height=813211, listed=True)
        self.assertEqual((s["candidates_listed"], s["validated"], s["stored"], s["full_blocks"], s["rejected"]),
                         (1, 1, 1, 1, []))
        with self.psycopg.connect(self.admin) as c:
            self.assertEqual(c.execute("SELECT height, first_seen, header_source, full_block FROM stale_blocks "
                                       "WHERE block_hash = %s", (bytes.fromhex(H813),)).fetchone(),
                             (813210, None, "bitcoin-data/stale-blocks", True))
        self.assertEqual(self.store.blocks_or_stale_hashes([H813]), {H813})
        again = si.run(self.store, DATASET, str(FIX / "blocks"), from_height=813211, to_height=813211, listed=True)
        self.assertEqual((again["candidates_listed"], again["stored"]), (0, 0))

    def test_cli(self):
        import contextlib
        import io
        import json
        env = dict(PG_HOST=os.environ["PG_TEST_HOST"], PG_PORT=os.getenv("PG_TEST_PORT", "5432"),
                   PG_DATABASE=os.getenv("PG_TEST_DATABASE", "stratum"), PG_USER=os.environ["PG_TEST_USER"],
                   PG_PASSWORD=os.environ["PG_TEST_PASSWORD"], PG_SSLMODE="disable")
        saved = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        try:
            args = ["--csv", str(FIX / "stale-blocks.csv"), "--blocks-dir", str(FIX / "blocks"),
                    "--from-height", "813211", "--to-height", "813211"]
            for extra, stored in ((["--dry-run"], 0), ([], 1), ([], 0)):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(si.main(args + extra), 0)
                summary = json.loads(out.getvalue())
                self.assertEqual((summary["stored"], summary["dry_run"]), (stored, bool(extra)), extra)
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        with self.psycopg.connect(self.admin) as c:
            self.assertEqual(c.execute("SELECT header_source, full_block, mining_pool IS NOT NULL FROM stale_blocks "
                                       "WHERE block_hash = %s", (bytes.fromhex(H813),)).fetchone(),
                             ("bitcoin-data/stale-blocks", True, True))

    def test_coinbase_fill_of_a_stale_block_in_blocks(self):
        # #339: the stale block is a row our node saw (in blocks and stale_blocks), size already known
        hd = si.parse_header(DATASET[H813]["header"])
        with self.psycopg.connect(self.admin) as c:
            c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, bits, "
                      "merkle_root, size) VALUES (%s, 813210, %s, %s, '\\x00', %s, %s, 1)",
                      (bytes.fromhex(H813), self.block_time, self.block_time, hd["bits"], bytes.fromhex(hd["merkle_root"])))
            c.execute("""INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce,
                         merkle_root, chaintip_status, last_status, tip_hash, fork_height, was_active)
                         VALUES (%(b)s, 813210, %(p)s, 1, now(), 1, 1, %(m)s, 'valid-fork', 'valid-fork', %(b)s, 813209,
                                 true)""",
                      dict(b=bytes.fromhex(H813), p=bytes.fromhex(PREV813), m=bytes.fromhex(hd["merkle_root"])))
        missing = [r for r in self.store.stale_blocks_missing_coinbase() if r["block_hash"] == H813]
        self.assertEqual(missing, [{"block_hash": H813, "height": 813210, "merkle_root": hd["merkle_root"],
                                    "coinbase_txid": None}])
        dry = si.fill_coinbase(self.store, str(FIX / "blocks"), dry_run=True)
        self.assertIn({"height": 813210, "block_hash": H813}, dry["filled"])
        self.assertTrue(any(r["block_hash"] == H813 for r in self.store.stale_blocks_missing_coinbase()))
        s = si.fill_coinbase(self.store, str(FIX / "blocks"))
        self.assertIn({"height": 813210, "block_hash": H813}, s["filled"])
        blk = si.parse_block(bin_path(813210, H813).read_bytes())
        with self.psycopg.connect(self.admin) as c:
            row = c.execute("SELECT encode(merkle_branches, 'hex'), encode(coinbase_txid, 'hex'), "
                            "encode(coinbase_tx, 'hex'), size, weight, tx_count FROM blocks WHERE block_hash = %s",
                            (bytes.fromhex(H813),)).fetchone()
        # one transaction: empty branches; txid in internal byte order; size kept (only NULLs are filled)
        self.assertEqual(row, ("", blk["txids"][0].hex(), blk["coinbase"].hex(), 1, 1824, 1))
        self.assertFalse(any(r["block_hash"] == H813 for r in self.store.stale_blocks_missing_coinbase()))
        again = si.fill_coinbase(self.store, str(FIX / "blocks"))
        self.assertNotIn({"height": 813210, "block_hash": H813}, again["filled"])

    def test_a_wrong_parent_is_not_stored(self):
        with self.psycopg.connect(self.admin) as c:
            c.execute("UPDATE blocks SET block_hash = %s WHERE height = 813209", (bytes.fromhex("00" * 32),))
        s = si.run(self.store, DATASET, None, from_height=813211, to_height=813211)
        self.assertEqual((s["stored"], [r["reason"] for r in s["rejected"]]), (0, ["prev_mismatch"]))
        with self.psycopg.connect(self.admin) as c:
            self.assertEqual(c.execute("SELECT count(*) FROM stale_blocks WHERE block_hash = %s",
                                       (bytes.fromhex(H813),)).fetchone()[0], 0)

    def test_deep_stale_branch_in_postgres(self):
        """#496: multi-block stale branch across stored and in-batch parents."""
        bits = 0x1702353D
        t = datetime(2026, 8, 8, 19, 30, tzinfo=timezone.utc)
        with self.psycopg.connect(self.admin) as c:
            for h, bh, b in ((961631, PREV961632, 0x17023AD4), (961632, "00" * 4 + "22" * 28, bits),
                             (961633, "00" * 4 + "33" * 28, bits), (961634, "00" * 4 + "44" * 28, bits)):
                c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, bits) "
                          "VALUES (%s, %s, %s, %s, '\\x00', %s)", (bytes.fromhex(bh), h, t, t, b))
        # First import only 961632 (simulating it already stored), then 961633..961634 in a second run.
        s1 = si.run(self.store, {H961632: BRANCH_961[H961632]}, from_height=961633, to_height=961635, listed=True)
        self.assertEqual((s1["validated"], s1["stored"]), (1, 1))
        self.assertEqual(self.store.stale_blocks_at([961632]),
                         {961632: [{"block_hash": H961632, "fork_height": 961631}]})
        s2 = si.run(self.store, BRANCH_961, from_height=961633, to_height=961635, listed=True)
        self.assertEqual((s2["candidates_listed"], s2["validated"], s2["stored"], s2["rejected"]), (2, 2, 2, []))
        with self.psycopg.connect(self.admin) as c:
            rows = c.execute(
                "SELECT height, encode(block_hash, 'hex'), fork_height, encode(tip_hash, 'hex') "
                "FROM stale_blocks WHERE height BETWEEN 961632 AND 961634 ORDER BY height").fetchall()
        self.assertEqual(rows, [
            (961632, H961632, 961631, H961632),
            (961633, H961633, 961631, H961634),
            (961634, H961634, 961631, H961634),
        ])
        again = si.run(self.store, BRANCH_961, from_height=961633, to_height=961635, listed=True)
        self.assertEqual((again["candidates_listed"], again["stored"]), (0, 0))

    def test_unlisted_candidate_filtering_in_postgres(self):
        """#547: end-to-end Postgres test of unknown_parent_candidates, epoch_provider_inputs, and never_appeared_evidence."""
        btc_bits = 0x17023A04
        other_bits = 0x180FFFFF
        t0 = datetime(2026, 9, 1, 12, 0, tzinfo=timezone.utc)
        # Epoch 450 starts at height 907200; use template heights 907201..907205 inside it.
        h_before = 907199
        h_base = 907200
        canon = {h: f"{0:019x}{h:045x}" for h in range(h_before, h_base + 6)}
        with self.psycopg.connect(self.admin) as c:
            for i, h in enumerate(range(h_before, h_base + 6)):
                bt = t0 + timedelta(minutes=10 * i)
                c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, bits) "
                          "VALUES (%s, %s, %s, %s, '\\x00', %s)",
                          (bytes.fromhex(canon[h]), h, bt, bt, btc_bits))
            feeds = {}
            for name in ("sp1", "sp2", "ind"):
                fname = f"{self.tag}-{name}"
                sid = c.execute("INSERT INTO sources (name, site) VALUES (%s, 'si') RETURNING id",
                                (fname,)).fetchone()[0]
                feeds[name] = (fname, sid)
            # Epoch 450 provider grouping: sp1 + sp2 share one provider (9/10 >= 0.80); ind is distinct.
            c.execute("INSERT INTO template_set_heights (height, templates) VALUES (%s, 30)", (h_base + 1,))
            for name in ("sp1", "sp2", "ind"):
                c.execute("INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates) "
                          "VALUES (%s, %s, NULL, 10, 20)", (h_base + 1, feeds[name][0]))
            fa, fb = sorted([feeds["sp1"][0], feeds["sp2"][0]])
            c.execute("INSERT INTO template_set_pairs (height, feed_a, pool_a, feed_b, pool_b, shared) "
                      "VALUES (%s, %s, NULL, %s, NULL, 9)", (h_base + 1, fa, fb))

            def ins_tpl(h, feed_key, prev_hex, at, nbits=btc_bits, full=False, job="j"):
                prev = c.execute("SELECT stratum_prev_hash_to_block_hash(%s)", (bytes.fromhex(prev_hex),)).fetchone()[0]
                branches = (b"\x11" * 32) if full else b""
                c.execute("INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, "
                          "coinbase2, merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length) "
                          "VALUES (%s, %s, %s, %s, %s, '\\x01', '\\x02', %s, 536870912, %s, 1, true, '\\x03', 8)",
                          (at, feeds[feed_key][1], h, job, prev, branches, nbits))

            # Height 907201: phantom invalid parent (2 providers) + other-chain high-zero block (2 providers, full)
            t1 = t0 + timedelta(minutes=10, seconds=5)
            h_phantom = "ff" * 32
            h_other = "0" * 19 + "01" + "0" * 43
            for fk in ("sp1", "ind"):
                ins_tpl(907201, fk, h_phantom, t1, nbits=btc_bits, job=f"ph-{fk}")
                ins_tpl(907201, fk, h_other, t1 + timedelta(seconds=1), nbits=other_bits, full=True, job=f"oc-{fk}")

            # Height 907202: never_appeared episode (2 providers, empty-only, return to 907200 at +5 s, rival at +20 s)
            t2 = t0 + timedelta(minutes=20, seconds=5)
            h_na = "0" * 19 + "02" + "0" * 43
            for fk in ("sp1", "ind"):
                ins_tpl(907202, fk, h_na, t2, job=f"na-{fk}")
                ins_tpl(907202, fk, canon[907201], t2 + timedelta(seconds=20), full=True, job=f"can-{fk}")
            ins_tpl(907201, "sp1", canon[907200], t2 + timedelta(seconds=5), job="ret-sp1")

            # Height 907203: single-provider multi-pool cluster (sp1 + sp2, empty-only, rival at +2 s)
            t3 = t0 + timedelta(minutes=30, seconds=5)
            h_sp = "0" * 19 + "03" + "0" * 43
            for fk in ("sp1", "sp2"):
                ins_tpl(907203, fk, h_sp, t3, job=f"sp-{fk}")
                ins_tpl(907203, fk, canon[907202], t3 + timedelta(seconds=2), full=True, job=f"spc-{fk}")

            # Height 907204: multi-provider valid-PoW candidate (sp1 + ind, empty-only, rival at +2 s) -> REPORTED
            t4 = t0 + timedelta(minutes=40, seconds=5)
            h_mp = "0" * 19 + "04" + "0" * 43
            for fk in ("sp1", "ind"):
                ins_tpl(907204, fk, h_mp, t4, job=f"mp-{fk}")
                ins_tpl(907204, fk, canon[907203], t4 + timedelta(seconds=2), full=True, job=f"mpc-{fk}")

            # Height 907205: single-pool full-template valid-PoW candidate (ind, full) -> REPORTED in unrecorded only
            t5 = t0 + timedelta(minutes=50, seconds=5)
            h_solo = "0" * 19 + "05" + "0" * 43
            ins_tpl(907205, "ind", h_solo, t5, full=True, job="solo")

        s = si.run(self.store, {}, from_height=907201, to_height=907205)
        self.assertEqual(s["not_in_dataset_filtered"], {
            "invalid_parent": 1,
            "other_chain": 1,
            "never_appeared": 1,
            "single_provider_only": 1,
        })
        self.assertEqual(s["multi_pool_not_in_dataset"], [
            {"height": 907203, "block_hash": h_mp, "pools": 2, "providers": 2, "has_full": False},
        ])
        self.assertEqual(s["unrecorded_not_in_dataset"], [
            {"height": 907203, "block_hash": h_mp, "pools": 2, "providers": 2, "has_full": False},
            {"height": 907204, "block_hash": h_solo, "pools": 1, "providers": 1, "has_full": True},
        ])


if __name__ == "__main__":
    unittest.main()
