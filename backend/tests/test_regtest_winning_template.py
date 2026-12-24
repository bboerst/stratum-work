"""Unit tests for the regtest Stratum template builder / miner helper (backend/tests/regtest_winning_template.py)."""
from __future__ import annotations

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from coinbase import coinbase_facts, strip_witness  # noqa: E402
from regtest_winning_template import (  # noqa: E402
    P2WSH_OP_TRUE_SPK,
    block_hash_to_stratum_prev_hash,
    build_p2wsh_op_true_spend,
    build_stratum_template,
    dsha256,
    encode_bip34_height,
    mine_template,
    mutate_merkle_branches,
)


def sample_gbt(n_txs: int = 4, height: int = 107) -> dict:
    txs = []
    for i in range(n_txs):
        raw = build_p2wsh_op_true_spend(f"{i + 1:064x}", 0, 49_9990_0000 - i * 10_000)
        # Non-witness serialization for txid: strip segwit marker/flag and witness stack
        stripped = strip_witness(raw)
        txid_display = dsha256(stripped)[::-1].hex()
        txs.append({"txid": txid_display, "data": raw.hex()})
    return {
        "height": height,
        "previousblockhash": "00" * 28 + "11223344",
        "version": 0x20000000,
        "bits": "207fffff",
        "curtime": 1798091000,
        "target": "7fffff" + "00" * 29,
        "coinbasevalue": 50_0000_0000 + n_txs * 10_000,
        "default_witness_commitment": "6a24aa21a9ed" + "ab" * 32,
        "transactions": txs,
    }


class RegtestWinningTemplateHelperTests(unittest.TestCase):
    def test_bip34_height_encoding(self):
        self.assertEqual(encode_bip34_height(0), b"\x00")
        self.assertEqual(encode_bip34_height(1), b"\x51")
        self.assertEqual(encode_bip34_height(16), b"\x60")
        self.assertEqual(encode_bip34_height(107), b"\x01\x6b")
        self.assertEqual(encode_bip34_height(127), b"\x01\x7f")
        self.assertEqual(encode_bip34_height(128), b"\x02\x80\x00")
        self.assertEqual(encode_bip34_height(975501), b"\x03\x8d\xe2\x0e")

    def test_stratum_prev_hash_is_self_inverse(self):
        h = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
        s = block_hash_to_stratum_prev_hash(h)
        self.assertEqual(s.hex(), "1c1d1e1f18191a1b14151617101112130c0d0e0f08090a0b0405060700010203")
        self.assertEqual(block_hash_to_stratum_prev_hash(s.hex()).hex(), h)

    def test_template_and_mined_block_roundtrip_through_coinbase_facts(self):
        gbt = sample_gbt(n_txs=4, height=107)
        tpl = build_stratum_template(gbt, "/regtest-winner/", P2WSH_OP_TRUE_SPK, 4, 8)
        self.assertEqual(tpl["branch_count"], 3)
        mined = mine_template(tpl, "aabbccdd", "0001020304050607")
        # Independent check via backend/coinbase.py (as backend/main.py runs on bitcoind's getblock verbosity 2)
        block_rpc = {
            "merkleroot": mined["merkle_root"],
            "tx": [
                {"txid": mined["coinbase_txid_display"], "hex": mined["coinbase_wire"]},
                *[{"txid": t} for t in tpl["txids_display"]],
            ],
        }
        facts = coinbase_facts(block_rpc)
        self.assertEqual(facts["merkle_branches"], tpl["merkle_branches"])
        self.assertEqual(facts["coinbase_txid"], mined["coinbase_txid_display"])
        self.assertEqual(facts["coinbase_tx"], mined["coinbase_stripped"])
        self.assertTrue(facts["coinbase_tx"].startswith(tpl["coinbase1"]))
        self.assertTrue(facts["coinbase_tx"].endswith(tpl["coinbase2"]))
        gap = len(bytes.fromhex(facts["coinbase_tx"])) - len(bytes.fromhex(tpl["coinbase1"])) - len(bytes.fromhex(tpl["coinbase2"]))
        self.assertEqual(gap, 12)

    def test_mutate_merkle_branches_depths(self):
        gbt = sample_gbt(n_txs=4, height=107)
        tpl = build_stratum_template(gbt, "/regtest-winner/")
        orig = bytes.fromhex(tpl["merkle_branches"])
        # Mutating tx 0 breaks branch 0 (depth 0)
        mut0 = bytes.fromhex(mutate_merkle_branches(gbt, 0))
        self.assertNotEqual(mut0[:32], orig[:32])
        # Mutating tx 3 (4th non-coinbase tx in 5-tx block) preserves branches 0 and 1, breaks branch 2 (depth 2)
        mut3 = bytes.fromhex(mutate_merkle_branches(gbt, 3))
        self.assertEqual(mut3[:64], orig[:64])
        self.assertNotEqual(mut3[64:96], orig[64:96])


if __name__ == "__main__":
    unittest.main()
