"""Regtest Bitcoin block / Stratum v1 template builder and PoW miner for #373.

Independent pure-stdlib implementation used by `backend/test-winning-template-e2e.sh` so the
regtest harness does not share merkle/witness code with `backend/coinbase.py`:
  1. `bitcoind -regtest` builds a real template via `getblocktemplate '{"rules":["segwit"]}'`.
  2. This module turns it into Stratum v1 fields (`coinbase1`, `coinbase2`, `merkle_branches`,
     `prev_hash`, `extranonce1_len`, `extranonce2_len`), then assembles a real coinbase with a
     miner's own `extranonce1` + `extranonce2` + SegWit witness, grinds a valid regtest PoW
     nonce, and serializes a consensus-valid block for `submitblock`.
  3. `bitcoind` validates the block, `backend/main.py` ingests it via ZMQ/RPC + `coinbase.py`,
     and Postgres `block_template_matches()` / `stale_block_template_matches()` verifies the match.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
from typing import Any, Dict, List, Sequence

# P2WSH(OP_TRUE): anyone-can-spend standard SegWit v0 scriptPubKey (sha256(0x51)).
# Spending it needs only witness stack [0x51] — valid, standard SegWit txs with no wallet or keys.
P2WSH_OP_TRUE_SPK = b"\x00\x20" + hashlib.sha256(b"\x51").digest()
# Alternate P2WSH(OP_2) scriptPubKey for testing a different payout script (wrong coinbase2).
P2WSH_ALT_SPK = b"\x00\x20" + hashlib.sha256(b"\x52").digest()


def dsha256(data: bytes) -> bytes:
    return hashlib.sha256(hashlib.sha256(data).digest()).digest()


def varint(n: int) -> bytes:
    if n < 0xFD:
        return bytes([n])
    if n <= 0xFFFF:
        return b"\xfd" + struct.pack("<H", n)
    if n <= 0xFFFFFFFF:
        return b"\xfe" + struct.pack("<I", n)
    return b"\xff" + struct.pack("<Q", n)


def encode_bip34_height(height: int) -> bytes:
    """Minimal BIP34 CScriptNum push for a block height (matches collector-go parseBIP34Height)."""
    if height < 0:
        raise ValueError(f"negative height: {height}")
    if height == 0:
        return b"\x00"
    if 1 <= height <= 16:
        return bytes([0x50 + height])
    buf = bytearray()
    n = height
    while n:
        buf.append(n & 0xFF)
        n >>= 8
    if buf[-1] & 0x80:
        buf.append(0x00)
    return bytes([len(buf)]) + bytes(buf)


def block_hash_to_stratum_prev_hash(block_hash_display_hex: str) -> bytes:
    """Display-order 32-byte block hash -> Stratum v1 prev_hash (eight 4-byte words reversed).

    Inverse of SQL `stratum_prev_hash_to_block_hash()`.
    """
    raw = bytes.fromhex(block_hash_display_hex)
    if len(raw) != 32:
        raise ValueError(f"expected 32-byte block hash, got {len(raw)}")
    return b"".join(raw[i:i + 4] for i in range(28, -1, -4))


def merkle_root_whole_tree(txids_internal: Sequence[bytes]) -> bytes:
    """Whole-tree Bitcoin merkle root (internal byte order), duplicating odd last nodes."""
    if not txids_internal:
        raise ValueError("empty txid list")
    level = list(txids_internal)
    while len(level) > 1:
        if len(level) % 2:
            level.append(level[-1])
        level = [dsha256(level[i] + level[i + 1]) for i in range(0, len(level), 2)]
    return level[0]


def stratum_merkle_branches(non_coinbase_txids_internal: Sequence[bytes]) -> List[bytes]:
    """Coinbase sibling path in Stratum v1 order (internal byte order, 32 bytes each)."""
    level: List[bytes] = [b"\x00" * 32, *non_coinbase_txids_internal]
    branches: List[bytes] = []
    while len(level) > 1:
        if len(level) % 2:
            level.append(level[-1])
        branches.append(level[1])
        level = [dsha256(level[i] + level[i + 1]) for i in range(0, len(level), 2)]
    return branches


def fold_merkle_branches(coinbase_txid_internal: bytes, branches: Sequence[bytes]) -> bytes:
    acc = coinbase_txid_internal
    for b in branches:
        acc = dsha256(acc + b)
    return acc


def build_p2wsh_op_true_spend(
    prev_txid_display: str,
    vout: int,
    value_sat: int,
    dest_spk: bytes = P2WSH_OP_TRUE_SPK,
) -> bytes:
    """Serialize a consensus-valid SegWit v0 transaction spending a P2WSH(OP_TRUE) output."""
    prev_internal = bytes.fromhex(prev_txid_display)[::-1]
    if len(prev_internal) != 32:
        raise ValueError("prev_txid_display must be 32 bytes")
    return b"".join([
        struct.pack("<I", 2),         # version 2
        b"\x00\x01",                  # segwit marker + flag
        b"\x01",                      # 1 input
        prev_internal,
        struct.pack("<I", vout),
        b"\x00",                      # empty scriptSig (SegWit)
        struct.pack("<I", 0xFFFFFFFD),
        b"\x01",                      # 1 output
        struct.pack("<Q", value_sat),
        varint(len(dest_spk)) + dest_spk,
        b"\x01\x01\x51",              # witness: 1 stack item of length 1 (OP_TRUE)
        struct.pack("<I", 0),         # locktime 0
    ])


def build_stratum_template(
    gbt: Dict[str, Any],
    pool_tag: str,
    payout_spk: bytes = P2WSH_OP_TRUE_SPK,
    extranonce1_len: int = 4,
    extranonce2_len: int = 8,
) -> Dict[str, Any]:
    """Turn a Bitcoin Core `getblocktemplate` response into a Stratum v1 job template."""
    height = int(gbt["height"])
    coinbase_value = int(gbt["coinbasevalue"])
    witness_commit_hex = gbt.get("default_witness_commitment") or ""
    has_witness = bool(witness_commit_hex)

    tag_bytes = pool_tag.encode("ascii")
    script_prefix = encode_bip34_height(height) + tag_bytes
    script_sig_len = len(script_prefix) + extranonce1_len + extranonce2_len
    if not (2 <= script_sig_len <= 100):
        raise ValueError(f"coinbase scriptSig length {script_sig_len} outside [2, 100]")

    coinbase1 = b"".join([
        struct.pack("<I", 2),         # version 2 (non-witness Stratum format)
        b"\x01",                      # 1 input
        b"\x00" * 32,                 # coinbase null prevout txid
        b"\xff\xff\xff\xff",          # coinbase null prevout vout
        varint(script_sig_len),
        script_prefix,
    ])

    outputs = [struct.pack("<Q", coinbase_value) + varint(len(payout_spk)) + payout_spk]
    if has_witness:
        wc_spk = bytes.fromhex(witness_commit_hex)
        outputs.append(struct.pack("<Q", 0) + varint(len(wc_spk)) + wc_spk)

    coinbase2 = b"".join([
        b"\xff\xff\xff\xff",          # input sequence
        varint(len(outputs)),
        *outputs,
        struct.pack("<I", 0),         # locktime
    ])

    txs = gbt.get("transactions") or []
    txids_display = [tx["txid"] for tx in txs]
    txids_internal = [bytes.fromhex(t)[::-1] for t in txids_display]
    branches = stratum_merkle_branches(txids_internal)

    return {
        "height": height,
        "previousblockhash": gbt["previousblockhash"],
        "prev_hash": block_hash_to_stratum_prev_hash(gbt["previousblockhash"]).hex(),
        "version": int(gbt["version"]),
        "nbits": int(gbt["bits"], 16),
        "ntime": int(gbt["curtime"]),
        "target": gbt["target"],
        "coinbase1": coinbase1.hex(),
        "coinbase2": coinbase2.hex(),
        "extranonce1_len": extranonce1_len,
        "extranonce2_len": extranonce2_len,
        "merkle_branches": b"".join(branches).hex(),
        "branch_count": len(branches),
        "has_witness_commitment": has_witness,
        "txids_display": txids_display,
        "tx_data": [tx["data"] for tx in txs],
    }


def mine_template(
    tpl: Dict[str, Any],
    winning_en1_hex: str,
    winning_en2_hex: str,
    max_nonce: int = 10_000_000,
) -> Dict[str, Any]:
    """Assemble the coinbase with winning extranonces, grind a valid PoW nonce, and serialize the block."""
    en1 = bytes.fromhex(winning_en1_hex)
    en2 = bytes.fromhex(winning_en2_hex)
    if len(en1) != tpl["extranonce1_len"] or len(en2) != tpl["extranonce2_len"]:
        raise ValueError("extranonce length mismatch with template")

    cb1 = bytes.fromhex(tpl["coinbase1"])
    cb2 = bytes.fromhex(tpl["coinbase2"])
    cb_stripped = cb1 + en1 + en2 + cb2
    cb_txid_internal = dsha256(cb_stripped)

    raw_branches = bytes.fromhex(tpl["merkle_branches"])
    branches = [raw_branches[i:i + 32] for i in range(0, len(raw_branches), 32)]
    merkle_root_internal = fold_merkle_branches(cb_txid_internal, branches)

    txids_internal = [bytes.fromhex(t)[::-1] for t in tpl["txids_display"]]
    expected_root = merkle_root_whole_tree([cb_txid_internal, *txids_internal])
    if merkle_root_internal != expected_root:
        raise AssertionError("folded merkle root disagrees with whole-tree merkle root")

    if tpl["has_witness_commitment"]:
        # SegWit coinbase wire format: marker/flag 00 01 + 1-item witness stack of 32 zero bytes
        cb_wire = (
            cb_stripped[:4]
            + b"\x00\x01"
            + cb_stripped[4:-4]
            + b"\x01\x20"
            + (b"\x00" * 32)
            + cb_stripped[-4:]
        )
    else:
        cb_wire = cb_stripped

    prev_internal = bytes.fromhex(tpl["previousblockhash"])[::-1]
    target_int = int(tpl["target"], 16)
    prefix = (
        struct.pack("<I", int(tpl["version"]))
        + prev_internal
        + merkle_root_internal
        + struct.pack("<II", int(tpl["ntime"]), int(tpl["nbits"]))
    )

    for nonce in range(max_nonce):
        header = prefix + struct.pack("<I", nonce)
        block_hash_internal = dsha256(header)
        if int.from_bytes(block_hash_internal, "little") <= target_int:
            txs_raw = [bytes.fromhex(x) for x in tpl["tx_data"]]
            block_bytes = b"".join([header, varint(1 + len(txs_raw)), cb_wire, *txs_raw])
            return {
                "block_hash": block_hash_internal[::-1].hex(),
                "merkle_root": merkle_root_internal[::-1].hex(),
                "coinbase_txid_internal": cb_txid_internal.hex(),
                "coinbase_txid_display": cb_txid_internal[::-1].hex(),
                "coinbase_stripped": cb_stripped.hex(),
                "coinbase_wire": cb_wire.hex(),
                "nonce": nonce,
                "block_hex": block_bytes.hex(),
            }
    raise RuntimeError(f"failed to find PoW nonce within {max_nonce} attempts")


def mutate_merkle_branches(gbt: Dict[str, Any], tx_index: int) -> str:
    """Return Stratum merkle_branches hex with non-coinbase transaction `tx_index` replaced."""
    txids = [bytes.fromhex(tx["txid"])[::-1] for tx in (gbt.get("transactions") or [])]
    if not (0 <= tx_index < len(txids)):
        raise ValueError(f"tx_index {tx_index} out of range for {len(txids)} transactions")
    txids[tx_index] = dsha256(f"mutated-tx-{tx_index}".encode("ascii"))
    return b"".join(stratum_merkle_branches(txids)).hex()


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Regtest Stratum template builder and PoW miner (#373).")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sp_spend = sub.add_parser("spend-tx")
    sp_spend.add_argument("prev_txid")
    sp_spend.add_argument("vout", type=int)
    sp_spend.add_argument("value_sat", type=int)

    sp_tpl = sub.add_parser("make-template")
    sp_tpl.add_argument("--pool-tag", required=True)
    sp_tpl.add_argument("--en1-len", type=int, default=4)
    sp_tpl.add_argument("--en2-len", type=int, default=8)
    sp_tpl.add_argument("--alt-payout", action="store_true")

    sp_mine = sub.add_parser("mine-block")
    sp_mine.add_argument("--en1", required=True)
    sp_mine.add_argument("--en2", required=True)

    sp_mut = sub.add_parser("mutate-branches")
    sp_mut.add_argument("--tx-index", type=int, required=True)

    args = ap.parse_args(argv)
    if args.cmd == "spend-tx":
        print(build_p2wsh_op_true_spend(args.prev_txid, args.vout, args.value_sat).hex())
        return 0
    if args.cmd == "make-template":
        gbt = json.load(sys.stdin)
        spk = P2WSH_ALT_SPK if args.alt_payout else P2WSH_OP_TRUE_SPK
        print(json.dumps(build_stratum_template(gbt, args.pool_tag, spk, args.en1_len, args.en2_len)))
        return 0
    if args.cmd == "mine-block":
        tpl = json.load(sys.stdin)
        print(json.dumps(mine_template(tpl, args.en1, args.en2)))
        return 0
    if args.cmd == "mutate-branches":
        gbt = json.load(sys.stdin)
        print(mutate_merkle_branches(gbt, args.tx_index))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
