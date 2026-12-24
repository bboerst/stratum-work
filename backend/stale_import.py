"""Stale blocks our node never saw, from the public stale-blocks dataset (#243). Postgres mode only.

Templates point to a block we may not have stored when pools built on it: a template's prev_hash is the hash of the block it builds
on. When that hash is no block we know (bitcoin_parents: blocks and stale_blocks), the block lost a race before our
node had it, or it is from before stale-block tracking (backend/stale_blocks.py records only what the node's
getchaintips knows). Our node can't give us its header, but the public dataset github.com/bitcoin-data/stale-blocks
(CC0) often can: `stale-blocks.csv` (height,hash,header hex where known) and `blocks/<height>-<hash>.bin` (raw blocks).

Candidates: (height, prev_hash) pairs of templates whose prev_hash is no known block, read per height chunk through
the templates height index and only inside each height's receive window (template_height_windows(): a re-sent old job
or another chain's template at that height doesn't count). A parent is stored only if the dataset has it and it
passes every check below, whether one pool or several (distinct sources.name) built on it: raw pool count alone
doesn't prove an unknown parent was an accepted Bitcoin block (feeds can share a template provider, send invalid
parents, or build empty templates on a header that never appeared). A parent the dataset lacks is reported
(unrecorded_not_in_dataset, with the >= 2-pool subset in multi_pool_not_in_dataset) only when its templates match
Bitcoin's nbits, its parent hash meets the exact proof-of-work target (never a leading-zero prefix check), the
episode doesn't match the never-appeared signature, and either >= 2 independent template providers or at least one
non-empty template built on it. Every candidate's header is checked before anything is stored:
  - hash      dsha256(header), reversed, equals the dataset's hash and the templates' prev_hash
  - pow       the hash meets the header's bits target (and the target is within mainnet's proof-of-work limit)
  - bits      the header's bits equal the best chain block's at the same height (same difficulty period), when we
              have it; "difficulty_unchecked" counts the blocks where we don't
  - prev      the header builds on our best block at height - 1 (blocks_best), or on a stale block at height - 1
              (already in stale_blocks or validated earlier in the same run)
  - height    the dataset height is the template height - 1, and our best block at that height is another block
Anything failing is reported and skipped, never stored. A stored row: header_source 'bitcoin-data/stale-blocks',
chaintip_status = last_status = 'not-in-node' (no status of our node applies), tip_hash the branch's tip (itself for
a single block, the deepest descendant in the run for a deeper branch), fork_height the parent's fork_height
(height - 1 when the parent is on the active chain), first_seen the earliest template on it from a timeable connection
(when we first had evidence of it; a block only VPN connections built on is rejected: no arrival time), was_active
false.

Full block: when the dataset has its .bin, the block must parse exactly (every byte), carry the validated header, and
its transactions must fold to the header's merkle root (backend/coinbase.py); then its coinbase, size, weight and pool
(the backend's pool identification over the coinbase script and payout addresses) are stored. A block file that fails
is reported and only the header is stored.

From the dataset (--listed, #495): a stale block no collected template built on leaves no candidate above, so our
node is the only other way to learn of it, and nodes rarely receive a block that lost (peers announce only their own
best tip). With --listed the candidates are the dataset's blocks in the height range that we don't know instead, each
with the templates built on it (one height and one parent per block, never a scan of every template), checked the
same way: hash, proof of work at our chain's difficulty, parent = our best block or a stale block at height - 1,
height, another best block at its height, the merkle root of a full block. Without a template naming it, its proof is
its work. A block no
template built on, or only VPN connections did, is stored with first_seen NULL: we have no time of our own for it.
Parents the dataset doesn't have (multi_pool_not_in_dataset) are only found by the template scan.

Idempotent: candidates exclude known blocks and the insert is ON CONFLICT DO NOTHING. --dry-run stores nothing.

    python -m stale_import --csv stale-blocks.csv [--blocks-dir blocks/] [--dry-run] [--from-height H] [--to-height H]
    python -m stale_import --fetch [--listed] [--recent N]    # the dataset from GitHub; the last N template heights

--fetch reads stale-blocks.csv from STALE_BLOCKS_DATASET_URL (default: the dataset's GitHub raw URL) and, for a
validated block only, its blocks/<height>-<hash>.bin (a missing file: the header alone is stored; any other fetch
failure: the block is skipped this run and retried on the next, so a transient error never leaves a header-only row).

Coinbase fill (--coinbase-fill, #339): stale blocks our node did see are in `blocks` (and `stale_blocks`), so the
import above leaves them alone; the coinbase fill (coinbase_fill.py) can't get their data once the node has pruned
them, because peers don't serve stale blocks. For every such row still without merkle branches, coinbase txid or
coinbase bytes, the dataset's `blocks/<height>-<hash>.bin` is read and checked: its header hashes to the row's
block hash, the block parses exactly and its transactions fold to the stored merkle root (full_block_fields), and the
witness-stripped coinbase hashes to the coinbase txid (and to the stored one, if any). Only then are the branches,
coinbase txid and bytes stored, plus size, weight and transaction count, each only where still NULL (the coinbase
fill's store methods). Every block is reported: filled, not_in_dataset or failed (with the check). Idempotent; with
--dry-run nothing is stored. No CSV needed:

    python -m stale_import --coinbase-fill --blocks-dir blocks/ [--dry-run]

Connects like the backend (PG_HOST, PG_PORT, PG_DATABASE, PG_USER, PG_PASSWORD, PG_SSLMODE, PG_SSLROOTCERT), as a user
in the stratum_backend role. Prints the summary as JSON.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import logging
import os
import pathlib
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from coinbase import _varint, coinbase_facts, dsha256, fold, merkle_branches, strip_witness

HEADER_SOURCE = "bitcoin-data/stale-blocks"
STATUS = "not-in-node"
CHUNK_HEIGHTS = 1000
POW_LIMIT = 0xFFFF << 208          # mainnet: bits 0x1d00ffff
RETARGET_INTERVAL = 2016
PROVIDER_SHARE_MIN = 0.8
PROVIDER_SETS_MIN = 5
NEVER_APPEARED_HEAD_START_MS = 10_000
DATASET_URL = "https://raw.githubusercontent.com/bitcoin-data/stale-blocks/master/"
USER_AGENT = "stratum-work/1.0 (+https://stratum.work)"
FETCH_TIMEOUT_S = 60
CSV_MAX_BYTES = 64 << 20           # the CSV is ~1 MB
BLOCK_MAX_BYTES = 8 << 20          # a block is at most 4 MB serialized

logger = logging.getLogger("backend.stale_import")


# --- header ------------------------------------------------------------------------------------------------------------
def bits_target(bits: int) -> Optional[int]:
    """The target a compact nBits encodes; None for a negative, zero-mantissa, or out-of-range encoding."""
    if not isinstance(bits, int) or isinstance(bits, bool) or bits < 0 or bits > 0xFFFFFFFF:
        return None
    exp, mant = bits >> 24, bits & 0x007FFFFF
    if bits & 0x00800000 or mant == 0:
        return None
    return mant >> (8 * (3 - exp)) if exp <= 3 else mant << (8 * (exp - 3))


def meets_pow(block_hash: str, bits: Optional[int]) -> bool:
    """Whether a display-order block hash meets the exact compact target of `bits` within mainnet's POW_LIMIT."""
    if not isinstance(block_hash, str) or len(block_hash) != 64 or bits is None:
        return False
    try:
        hash_int = int(block_hash, 16)
    except ValueError:
        return False
    target = bits_target(bits)
    return target is not None and target <= POW_LIMIT and hash_int <= target


def bitcoin_difficulty(height: int, nbits: Optional[int], bits_prev: Optional[int],
                       bits_at: Optional[int]) -> Optional[bool]:
    """Whether the templates' nbits equal Bitcoin's bits at `height` (bits_at on a retarget height, else bits_prev).
    None when either side is unavailable."""
    ref = bits_at if height % RETARGET_INTERVAL == 0 else bits_prev
    if ref is None or nbits is None:
        return None
    return nbits == ref


def group_epoch_providers(nodes: List[Dict[str, Any]], pairs: List[Dict[str, Any]]) -> Dict[str, int]:
    """Group an epoch's (feed, pool_id) nodes into template providers using the site's exact threshold rule
    (PROVIDER_SETS_MIN = 5, PROVIDER_SHARE_MIN = 0.80). Returns {feed: provider_group_id} for feeds whose largest
    node has at least PROVIDER_SETS_MIN sets; unmapped feeds are omitted."""
    info: Dict[str, Dict[str, Any]] = {}
    for n in nodes:
        pool_id = n.get("pool_id")
        key = f"{n['feed']}\x00{'' if pool_id is None else pool_id}"
        cur = info.get(key)
        if cur is None:
            info[key] = {"feed": n["feed"], "pool_id": pool_id, "sets": int(n["sets"]), "templates": int(n["templates"])}
        else:
            cur["sets"] += int(n["sets"])
            cur["templates"] += int(n["templates"])
    shared: Dict[Tuple[str, str], int] = {}
    for p in pairs:
        pa, pb = p.get("pool_a"), p.get("pool_b")
        a = f"{p['feed_a']}\x00{'' if pa is None else pa}"
        b = f"{p['feed_b']}\x00{'' if pb is None else pb}"
        if a == b:
            continue
        edge = (a, b) if a < b else (b, a)
        shared[edge] = shared.get(edge, 0) + int(p["shared"])
    parent = {k: k for k in info}

    def find(x: str) -> str:
        r = x
        while parent[r] != r:
            r = parent[r]
        while parent[x] != r:
            nx = parent[x]
            parent[x] = r
            x = nx
        return r

    for (a, b), sh in shared.items():
        sa = info[a]["sets"] if a in info else 0
        sb = info[b]["sets"] if b in info else 0
        small = min(sa, sb)
        if small < PROVIDER_SETS_MIN or sh / small < PROVIDER_SHARE_MIN:
            continue
        ra, rb = find(a), find(b)
        if ra != rb:
            if rb < ra:
                parent[ra] = rb
            else:
                parent[rb] = ra

    index: Dict[str, int] = {}
    group_of: Dict[str, int] = {}
    for k in sorted(info):
        root = find(k)
        if root not in index:
            index[root] = len(index)
        group_of[k] = index[root]

    best_feed: Dict[str, Tuple[int, int, str]] = {}
    for k, n in info.items():
        cand = (n["sets"], n["templates"], k)
        prev = best_feed.get(n["feed"])
        if prev is None or cand > prev:
            best_feed[n["feed"]] = cand

    return {feed: group_of[key] for feed, (sets, _templates, key) in best_feed.items() if sets >= PROVIDER_SETS_MIN}


def count_feed_providers(pool_names: List[str], feed_of: Optional[Dict[str, int]]) -> Optional[int]:
    """Distinct template providers among `pool_names`, or None when the epoch is uncounted (unmapped feeds excluded)."""
    if feed_of is None:
        return None
    return len({feed_of[name] for name in pool_names if name in feed_of})


def _first_bits(rows: List[Dict[str, Any]]) -> Optional[int]:
    return next((b["bits"] for b in rows if b.get("bits") is not None), None)


def is_never_appeared(candidate: Dict[str, Any], best: Dict[int, List[Dict[str, Any]]],
                      stale: Dict[int, List[Dict[str, Any]]], evidence: Dict[str, Any],
                      tip_height: Optional[int] = None) -> bool:
    """Whether an unknown parent that passed Bitcoin nbits + PoW matches the never_appeared signature:
    (1) empty templates only (has_full is False), (2) earliest timeable work >= 10 s before any rival Bitcoin block
    at the same height (active chain, recorded stale, or another Bitcoin-PoW parent), and (3) at least one timeable
    feed went back to the block before (height - 2) at height - 1."""
    if candidate.get("has_full"):
        return False
    first_seen = candidate.get("first_seen")
    if first_seen is None or not evidence.get("went_back"):
        return False
    h = candidate["height"]
    canonical_hashes = {b["block_hash"] for b in best.get(h - 1, ())}
    stale_hashes = {b["block_hash"] for b in stale.get(h - 1, ())}
    bits_prev = _first_bits(best.get(h - 1, ()))
    bits_at = _first_bits(best.get(h, ()))
    first_rival: Optional[datetime] = None
    for other in evidence.get("other_parents", ()):
        o_first = other.get("first_seen")
        o_hash = other.get("block_hash")
        if o_first is None or not o_hash:
            continue
        is_rival = o_hash in canonical_hashes or o_hash in stale_hashes
        if not is_rival:
            o_nbits = other.get("nbits")
            o_diff = bitcoin_difficulty(h, o_nbits, bits_prev, bits_at)
            retarget_at_tip = (
                o_diff is None and h % RETARGET_INTERVAL == 0 and bits_at is None
                and bits_prev is not None and o_nbits is not None
                and tip_height is not None and abs((h - 1) - tip_height) <= 1
                and bits_target(o_nbits) is not None and bits_target(o_nbits) <= POW_LIMIT
            )
            if (o_diff is True or retarget_at_tip) and meets_pow(o_hash, bits_prev if bits_prev is not None else o_nbits):
                is_rival = True
        if is_rival and (first_rival is None or o_first < first_rival):
            first_rival = o_first
    if first_rival is None:
        return True
    return (first_rival - first_seen) >= timedelta(milliseconds=NEVER_APPEARED_HEAD_START_MS)


def classify_unlisted_candidate(candidate: Dict[str, Any], best: Dict[int, List[Dict[str, Any]]],
                                *, tip_height: Optional[int] = None, providers: Optional[int] = None,
                                never_appeared: bool = False) -> Tuple[bool, str]:
    """Strictly ordered acceptance check for an unknown parent not in the stale-blocks dataset:
      1. Exact Bitcoin nbits match (checked before PoW so other-chain high-leading-zero blocks are 'other_chain')
      2. Exact PoW target check (hash <= target(bits) <= POW_LIMIT)
      3. Exclude never_appeared episodes
      4. Require >= 2 distinct template providers OR at least one non-empty template (has_full)
    Returns (accepted, reason)."""
    h = candidate["height"]
    bits_prev = _first_bits(best.get(h - 1, ()))
    bits_at = _first_bits(best.get(h, ()))
    nbits = candidate.get("nbits")
    diff = bitcoin_difficulty(h, nbits, bits_prev, bits_at)
    if diff is False:
        return False, "other_chain"
    if diff is None:
        retarget_at_tip = (
            h % RETARGET_INTERVAL == 0 and bits_at is None and bits_prev is not None and nbits is not None
            and tip_height is not None and abs((h - 1) - tip_height) <= 1
            and bits_target(nbits) is not None and bits_target(nbits) <= POW_LIMIT
        )
        if not retarget_at_tip:
            return False, "undetermined"
    pow_bits = bits_prev if bits_prev is not None else nbits
    if not meets_pow(candidate["block_hash"], pow_bits):
        return False, "invalid_parent"
    if never_appeared:
        return False, "never_appeared"
    if candidate.get("has_full"):
        return True, "accepted"
    if providers is not None and providers >= 2:
        return True, "accepted"
    if providers is None:
        return False, "uncounted_epoch"
    return False, "single_provider_only" if providers == 1 else "unmapped_provider_only"


def parse_header(header: bytes) -> Dict[str, Any]:
    """An 80-byte header's fields, hashes in display (RPC) order like the tracker stores them."""
    if len(header) != 80:
        raise ValueError(f"header is {len(header)} bytes, not 80")
    return {
        "block_hash": dsha256(header)[::-1].hex(),
        "version": int.from_bytes(header[0:4], "little", signed=True),
        "prev_hash": header[4:36][::-1].hex(),
        "merkle_root": header[36:68][::-1].hex(),
        "time": int.from_bytes(header[68:72], "little"),
        "bits": int.from_bytes(header[72:76], "little"),
        "nonce": int.from_bytes(header[76:80], "little"),
    }


def read_dataset(path: str) -> Dict[str, Dict[str, Any]]:
    """stale-blocks.csv -> {hash: {hash, height, header (bytes or None)}}. Rows that don't parse are left out."""
    with open(path, newline="") as f:
        return parse_dataset(f.read())


def parse_dataset(text: str) -> Dict[str, Dict[str, Any]]:
    """read_dataset over the CSV's text."""
    out: Dict[str, Dict[str, Any]] = {}
    for row in csv.DictReader(text.splitlines()):
        try:
            h = (row.get("hash") or "").strip().lower()
            header = (row.get("header") or "").strip()
            bytes.fromhex(h)
            out[h] = {"hash": h, "height": int(row["height"]), "header": bytes.fromhex(header) if header else None}
        except (ValueError, KeyError, TypeError):
            continue
    return out


def validate(candidate: Dict[str, Any], entry: Dict[str, Any], best: Dict[int, List[Dict[str, Any]]],
             stale: Optional[Dict[int, List[Dict[str, Any]]]] = None) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """(header fields, None) when the dataset entry is the block the candidate's templates built on, else
    (None, reason). best: {height: [{block_hash, bits}]} from blocks_best at height - 1 and height.
    stale: {height: [{block_hash, fork_height}]} of known stale blocks (stored or validated earlier in the run)."""
    h = candidate["height"] - 1          # the stale block's height (templates at h + 1 build on it)
    if entry["header"] is None:
        return None, "no_header"
    try:
        hd = parse_header(entry["header"])
    except ValueError:
        return None, "bad_header"
    if hd["block_hash"] != entry["hash"] or hd["block_hash"] != candidate["block_hash"]:
        return None, "hash_mismatch"
    if not meets_pow(hd["block_hash"], hd["bits"]):
        return None, "pow"
    if entry["height"] != h:
        return None, "height_mismatch"
    same = best.get(h, [])
    if any(b["block_hash"] == hd["block_hash"] for b in same):
        return None, "on_best_chain"
    known_bits = {b["bits"] for b in same if b.get("bits") is not None}
    if known_bits and hd["bits"] not in known_bits:
        return None, "bits_mismatch"
    if hd["prev_hash"] in {b["block_hash"] for b in best.get(h - 1, [])}:
        fork_height = h - 1
    else:
        parent = next((b for b in (stale or {}).get(h - 1, []) if b["block_hash"] == hd["prev_hash"]), None)
        if parent is None:
            return None, "prev_mismatch"
        fork_height = parent["fork_height"]
    hd["fork_height"] = fork_height
    hd["difficulty_checked"] = bool(known_bits)
    return hd, None


def _assign_branch_tips(rows: List[Dict[str, Any]]) -> None:
    """Set each row's tip_hash to its branch's tip in this batch (deepest descendant; ties to lowest hash)."""
    by_hash = {r["block_hash"]: r for r in rows}
    children: Dict[str, List[str]] = {}
    for r in rows:
        parent = by_hash.get(r["prev_hash"])
        if parent is not None and parent["height"] == r["height"] - 1:
            children.setdefault(r["prev_hash"], []).append(r["block_hash"])
    tips: Dict[str, Tuple[int, str]] = {}
    for r in sorted(rows, key=lambda r: r["height"], reverse=True):
        bh = r["block_hash"]
        child_tips = [tips[ch] for ch in children.get(bh, ())]
        tip = min(child_tips, key=lambda t: (-t[0], t[1])) if child_tips else (r["height"], bh)
        tips[bh] = tip
        r["tip_hash"] = tip[1]


# --- full block --------------------------------------------------------------------------------------------------------
def _tx_end(raw: bytes, i: int) -> int:
    """Index just past the transaction starting at raw[i]."""
    start = i
    segwit = raw[i + 4] == 0 and raw[i + 5] != 0
    if segwit and raw[i + 5] != 1:   # BIP144 defines flag 1 only (strip_witness wouldn't strip another)
        raise ValueError("unknown segwit flag")
    i += 6 if segwit else 4
    n_in, i = _varint(raw, i)
    for _ in range(n_in):
        i += 36
        n, i = _varint(raw, i)
        i += n + 4
    n_out, i = _varint(raw, i)
    for _ in range(n_out):
        i += 8
        n, i = _varint(raw, i)
        i += n
    if segwit:
        for _ in range(n_in):
            items, i = _varint(raw, i)
            for _ in range(items):
                n, i = _varint(raw, i)
                i += n
    i += 4
    if i > len(raw) or i - start < 10:
        raise ValueError("truncated transaction")
    return i


def parse_block(raw: bytes) -> Dict[str, Any]:
    """A raw block's header, transactions (raw), txids (internal order), size and weight. Every byte must belong to
    it (ValueError otherwise)."""
    if len(raw) < 81:
        raise ValueError("too short for a block")
    try:
        n_tx, i = _varint(raw, 80)
        txs = []
        for _ in range(n_tx):
            end = _tx_end(raw, i)
            txs.append(raw[i:end])
            i = end
        if i != len(raw) or n_tx == 0:
            raise ValueError("bytes left over after the transactions" if n_tx else "no transactions")
        nowit = [strip_witness(t) for t in txs]
    except IndexError as e:
        raise ValueError("truncated block") from e
    base = i - sum(len(t) for t in txs) + sum(len(t) for t in nowit)   # header + count + stripped transactions
    return {"header": raw[:80], "txs": txs, "txids": [dsha256(t) for t in nowit], "coinbase": nowit[0],
            "size": len(raw), "weight": 3 * base + len(raw)}


def parse_coinbase(tx: bytes) -> Tuple[bytes, List[Tuple[int, bytes]]]:
    """A witness-stripped coinbase's scriptSig and outputs [(value_sat, scriptPubKey)]. ValueError unless tx is
    exactly one such coinbase (nothing missing, nothing left over)."""
    try:
        n_in, i = _varint(tx, 4)
        if n_in != 1 or tx[i:i + 36] != b"\x00" * 32 + b"\xff" * 4:
            raise ValueError("the first transaction isn't a coinbase")
        i += 36
        n, i = _varint(tx, i)
        script_sig = tx[i:i + n]
        i += n + 4
        n_out, i = _varint(tx, i)
        outs = []
        for _ in range(n_out):
            value = int.from_bytes(tx[i:i + 8], "little")
            n, i = _varint(tx, i + 8)
            outs.append((value, tx[i:i + n]))
            i += n
    except IndexError as e:
        raise ValueError("truncated coinbase") from e
    if i + 4 != len(tx):   # i only grows, so any short slice above ends here too
        raise ValueError("truncated coinbase" if i + 4 > len(tx) else "bytes left over after the coinbase")
    return script_sig, outs


_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"


def _base58check(payload: bytes) -> str:
    data = payload + hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    n, out = int.from_bytes(data, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = _B58[r] + out
    return "1" * (len(data) - len(data.lstrip(b"\x00"))) + out


def _bech32_polymod(values: List[int]) -> int:
    gen = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)
    chk = 1
    for v in values:
        top = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for k in range(5):
            chk ^= gen[k] if (top >> k) & 1 else 0
    return chk


def _segwit_address(version: int, program: bytes, hrp: str = "bc") -> str:
    data, acc, bits = [version], 0, 0
    for b in program:
        acc, bits = acc << 8 | b, bits + 8
        while bits >= 5:
            bits -= 5
            data.append(acc >> bits & 31)
    if bits:
        data.append(acc << (5 - bits) & 31)
    const = 1 if version == 0 else 0x2BC830A3          # bech32 (BIP173) / bech32m (BIP350)
    hrp_exp = [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]
    pm = _bech32_polymod(hrp_exp + data + [0] * 6) ^ const
    return hrp + "1" + "".join(_BECH32[d] for d in data + [pm >> 5 * (5 - k) & 31 for k in range(6)])


def script_address(spk: bytes) -> Optional[str]:
    """The mainnet address of a standard output script (P2PKH, P2SH, segwit v0..v16), as the node's RPC shows it;
    None for anything else (P2PK, multisig, OP_RETURN, ...), never a guess."""
    if len(spk) == 25 and spk[:3] == b"\x76\xa9\x14" and spk[23:] == b"\x88\xac":
        return _base58check(b"\x00" + spk[3:23])
    if len(spk) == 23 and spk[:2] == b"\xa9\x14" and spk[22] == 0x87:
        return _base58check(b"\x05" + spk[2:22])
    if 4 <= len(spk) <= 42 and (spk[0] == 0 or 0x51 <= spk[0] <= 0x60) and spk[1] == len(spk) - 2:
        version = 0 if spk[0] == 0 else spk[0] - 0x50
        if version == 0 and len(spk) - 2 not in (20, 32):
            return None
        return _segwit_address(version, spk[2:])
    return None


def full_block_fields(raw: bytes, header: bytes, merkle_root: str,
                      identify: Optional[Callable[[str, List[str]], Dict[str, Any]]]) -> Dict[str, Any]:
    """The stale_blocks full-block columns from a raw block whose header is the validated one; ValueError if the
    block doesn't check out."""
    blk = parse_block(raw)
    if blk["header"] != header:
        raise ValueError("the block's header isn't the validated header")
    branches = merkle_branches(blk["txids"])
    if fold(blk["txids"][0], branches)[::-1].hex() != merkle_root:
        raise ValueError("the transactions don't fold to the header's merkle root")
    if dsha256(blk["coinbase"]) != blk["txids"][0]:
        raise ValueError("the witness-stripped coinbase doesn't hash to its txid")
    script_sig, outs = parse_coinbase(blk["coinbase"])
    outputs = [{"value_sat": v, "script_pubkey": spk.hex(), "address": script_address(spk)} for v, spk in outs]
    # addresses by the value paid to them, highest first (bitcoin_utils.extract_coinbase_data's order)
    paid: Dict[str, int] = {}
    for o in outputs:
        if o["address"]:
            paid[o["address"]] = paid.get(o["address"], 0) + o["value_sat"]
    addresses = sorted((o["address"] for o in outputs if o["address"]), key=lambda a: paid[a], reverse=True)
    mining_pool: Dict[str, Any] = {}
    if identify:
        try:
            mining_pool = identify(script_sig.hex(), addresses) or {}
        except Exception as e:
            logger.error("Pool identification failed: %s", e)
    return {"full_block": True, "block_fetched_at": datetime.now(timezone.utc), "coinbase_script_sig": script_sig.hex(),
            "coinbase_outputs": outputs, "tx_count": len(blk["txs"]), "size": blk["size"], "weight": blk["weight"],
            "mining_pool": mining_pool or {"name": "Unknown", "id": "unknown"},
            "merkle_branches": b"".join(branches).hex(),
            "coinbase_txid": blk["txids"][0][::-1].hex(),
            "coinbase_tx": blk["coinbase"].hex()}


# --- the dataset over HTTPS (--fetch) ----------------------------------------------------------------------------------
class BlockFetchFailed(Exception):
    """A block file couldn't be read for a reason other than its absence: retry on the next run."""


def http_get(url: str, max_bytes: int) -> Optional[bytes]:
    """The body at url; None on 404; an exception for anything else, or a body over max_bytes."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as r:
            body = r.read(max_bytes + 1)
    except urllib.error.HTTPError as e:
        e.close()
        if e.code == 404:
            return None
        raise
    if len(body) > max_bytes:
        raise ValueError(f"{url}: more than {max_bytes} bytes")
    return body


def fetch_dataset(base: str, get: Callable[[str, int], Optional[bytes]] = http_get) -> Dict[str, Dict[str, Any]]:
    body = get(base + "stale-blocks.csv", CSV_MAX_BYTES)
    if body is None:
        raise RuntimeError(f"{base}stale-blocks.csv: not found")
    return parse_dataset(body.decode())


def block_fetcher(base: str, get: Callable[[str, int], Optional[bytes]] = http_get) -> Callable[[int, str], Optional[bytes]]:
    """(height, hash) -> the dataset's raw block, None when it has none; BlockFetchFailed on any other failure."""
    def read(height: int, block_hash: str) -> Optional[bytes]:
        try:
            return get(f"{base}blocks/{height}-{block_hash}.bin", BLOCK_MAX_BYTES)
        except Exception as e:
            raise BlockFetchFailed(str(e)) from e
    return read


def block_dir_reader(blocks_dir: str) -> Callable[[int, str], Optional[bytes]]:
    def read(height: int, block_hash: str) -> Optional[bytes]:
        path = pathlib.Path(blocks_dir) / f"{height}-{block_hash}.bin"
        return path.read_bytes() if path.is_file() else None
    return read


# --- the import --------------------------------------------------------------------------------------------------------
def run(store: Any, dataset: Dict[str, Dict[str, Any]], blocks_dir: Optional[str] = None, dry_run: bool = False,
        from_height: Optional[int] = None, to_height: Optional[int] = None, chunk: int = CHUNK_HEIGHTS,
        identify: Optional[Callable[[str, List[str]], Dict[str, Any]]] = None,
        log: logging.Logger = logger, listed: bool = False,
        read_block: Optional[Callable[[int, str], Optional[bytes]]] = None) -> Dict[str, Any]:
    """Find candidates, validate them against the dataset and our best chain, store the valid ones (not with
    dry_run). store: a PostgresStore. listed: start from the dataset instead of the templates (every dataset block in
    the range we don't know, built on or not).
    read_block: (height, hash) -> raw block or None (default: from blocks_dir). Returns the summary."""
    s: Dict[str, Any] = {"dry_run": dry_run, "listed": listed, "heights": None, "candidates_multi_pool": 0,
                         "candidates_single_pool": 0, "in_dataset_multi_pool": 0, "in_dataset_single_pool": 0,
                         "candidates_listed": 0, "listed_built_on": 0, "validated": 0, "difficulty_unchecked": 0, "stored": 0,
                         "already_stored": 0, "full_blocks": 0, "rejected": [], "full_block_rejected": [],
                         "block_fetch_failed": [], "multi_pool_not_in_dataset": [],
                         "unrecorded_not_in_dataset": [], "not_in_dataset_filtered": {}}
    if read_block is None and blocks_dir:
        read_block = block_dir_reader(blocks_dir)
    lo, hi = store.block_height_range()
    if lo is None:
        return s
    tip_height = hi
    # templates at h build on the block at h - 1: blocks bound the heights (other chains' template heights don't)
    lo = max(lo + 1, from_height if from_height is not None else lo + 1)
    hi = min(hi + 1, to_height if to_height is not None else hi + 1)
    s["heights"] = [lo, hi]
    candidates = []
    unlisted = []
    if listed:
        # from the dataset: its blocks at the stale heights of this range (lo - 1 .. hi - 1) that we don't know, each
        # with the templates built on it (one height, one parent: an index read, not a scan of every template)
        rows = [e for e in dataset.values() if lo - 1 <= e["height"] <= hi - 1]
        known = store.blocks_or_stale_hashes([e["hash"] for e in rows]) if rows else set()
        for e in sorted(rows, key=lambda e: (e["height"], e["hash"])):
            if e["hash"] in known:
                continue
            ev = store.templates_on_parent(e["height"] + 1, e["hash"])
            s["candidates_listed"] += 1
            s["listed_built_on"] += ev["pools"] > 0
            candidates.append({"height": e["height"] + 1, "block_hash": e["hash"], "pools": ev["pools"],
                               "first_seen": ev["first_seen"]})
    for a in range(lo, hi + 1, chunk) if not listed else ():
        for c in store.unknown_parent_candidates(a, min(a + chunk - 1, hi)):
            multi = c["pools"] >= 2
            s["candidates_multi_pool" if multi else "candidates_single_pool"] += 1
            if c["block_hash"] in dataset:
                s["in_dataset_multi_pool" if multi else "in_dataset_single_pool"] += 1
                candidates.append(c)
            else:
                unlisted.append(c)
    candidates.sort(key=lambda c: c["height"])
    best_heights = {c["height"] - k for c in candidates for k in (1, 2)}
    best_heights |= {c["height"] - k for c in unlisted for k in (0, 1, 2)}
    best = store.best_blocks_at(sorted(best_heights))
    stale_heights = {c["height"] - 2 for c in candidates}
    stale: Dict[int, List[Dict[str, Any]]] = {
        h: list(v) for h, v in store.stale_blocks_at(sorted(stale_heights)).items()
    }
    if unlisted:
        epoch_cache: Dict[int, Optional[Dict[str, int]]] = {}
        get_epoch_inputs = getattr(store, "epoch_provider_inputs", None)
        get_na_evidence = getattr(store, "never_appeared_evidence", None)
        pow_unlisted: List[Dict[str, Any]] = []
        unlisted_stale_heights = set()
        for c in unlisted:
            # First pass: exact Bitcoin nbits + PoW before touching any per-height or per-epoch tables.
            ok_pow, reason = classify_unlisted_candidate(c, best, tip_height=tip_height, providers=2)
            if not ok_pow:
                s["not_in_dataset_filtered"][reason] = s["not_in_dataset_filtered"].get(reason, 0) + 1
                continue
            pow_unlisted.append(c)
            if not c.get("has_full") and c.get("first_seen") is not None:
                unlisted_stale_heights.add(c["height"] - 1)
        if unlisted_stale_heights - stale_heights:
            for h, v in store.stale_blocks_at(sorted(unlisted_stale_heights - stale_heights)).items():
                stale[h] = list(v)
        for c in pow_unlisted:
            na = False
            if not c.get("has_full") and c.get("first_seen") is not None and callable(get_na_evidence):
                before_rows = best.get(c["height"] - 2, ())
                before_hash = before_rows[0]["block_hash"] if before_rows else None
                ev = get_na_evidence(c["height"], c["block_hash"], before_hash)
                na = is_never_appeared(c, best, stale, ev, tip_height=tip_height)
            providers: Optional[int] = None
            if not na:
                if callable(get_epoch_inputs) and "pool_names" in c:
                    epoch = c["height"] // RETARGET_INTERVAL
                    if epoch not in epoch_cache:
                        ep_in = get_epoch_inputs(epoch)
                        epoch_cache[epoch] = (
                            None if ep_in is None else group_epoch_providers(ep_in["nodes"], ep_in["pairs"])
                        )
                    providers = count_feed_providers(c["pool_names"], epoch_cache[epoch])
                elif "providers" in c:
                    providers = c["providers"]
            accepted, reason = classify_unlisted_candidate(
                c, best, tip_height=tip_height, providers=providers, never_appeared=na)
            if not accepted:
                s["not_in_dataset_filtered"][reason] = s["not_in_dataset_filtered"].get(reason, 0) + 1
                continue
            item = {"height": c["height"] - 1, "block_hash": c["block_hash"], "pools": c["pools"],
                    "providers": providers, "has_full": bool(c.get("has_full"))}
            s["unrecorded_not_in_dataset"].append(item)
            if c["pools"] >= 2:
                s["multi_pool_not_in_dataset"].append(item)
    pending: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    for c in candidates:
        entry = dataset[c["block_hash"]]
        hd, reason = validate(c, entry, best, stale)
        if not reason and c["first_seen"] is None and not listed:
            # only kind 'vpn' sources built on it: their receive times are never an arrival, so no first_seen to store
            # (with --listed it is stored like a block nobody built on, first_seen NULL)
            reason = "only VPN connections built on it: no arrival time"
        if reason:
            s["rejected"].append({"height": c["height"] - 1, "block_hash": c["block_hash"], "pools": c["pools"],
                                  "reason": reason})
            log.warning("Rejected %s (templates at %d, %d pools): %s", c["block_hash"], c["height"], c["pools"], reason)
            continue
        s["validated"] += 1
        s["difficulty_unchecked"] += not hd["difficulty_checked"]
        h = c["height"] - 1
        row = {"block_hash": hd["block_hash"], "height": h, "prev_hash": hd["prev_hash"],
               "version": hd["version"], "block_time": datetime.fromtimestamp(hd["time"], timezone.utc),
               "bits": hd["bits"], "nonce": hd["nonce"], "merkle_root": hd["merkle_root"],
               "tip_hash": hd["block_hash"], "fork_height": hd["fork_height"], "first_seen": c["first_seen"],
               "full_block": False}
        try:
            raw = read_block(row["height"], row["block_hash"]) if read_block else None
        except BlockFetchFailed as e:
            s["block_fetch_failed"].append({"block_hash": row["block_hash"], "reason": str(e)})
            log.warning("Block file of %s couldn't be read, skipped until the next run: %s", row["block_hash"], e)
            continue
        if raw is not None:
            try:
                row.update(full_block_fields(raw, entry["header"], hd["merkle_root"], identify))
                s["full_blocks"] += 1
            except ValueError as e:
                s["full_block_rejected"].append({"block_hash": row["block_hash"], "reason": str(e)})
                log.warning("Full block %s rejected, storing the header only: %s", row["block_hash"], e)
        stale.setdefault(h, []).append({"block_hash": hd["block_hash"], "fork_height": hd["fork_height"]})
        pending.append((c, row))
    _assign_branch_tips([row for _, row in pending])
    if not dry_run:
        for c, row in pending:
            if store.insert_imported_stale_block(row):
                s["stored"] += 1
                log.info("Stored stale block %s at height %d (%d pools built on it, first at %s%s)", row["block_hash"],
                         row["height"], c["pools"], row["first_seen"], ", full block" if row["full_block"] else "")
            else:
                s["already_stored"] += 1
    return s


# --- coinbase data of stale blocks our node saw (#339) ------------------------------------------------------------------
def coinbase_doc(raw: bytes, row: Dict[str, Any]) -> Dict[str, Any]:
    """The coinbase fill's block document ({block_hash, merkle_branches, coinbase_txid, coinbase_tx} and "header":
    size, weight, transactions) from a dataset block for a stored row {block_hash, merkle_root, coinbase_txid};
    ValueError naming the failed check."""
    if not row.get("merkle_root"):
        raise ValueError("no stored merkle root to check against")
    if dsha256(raw[:80])[::-1].hex() != row["block_hash"]:
        raise ValueError("the block's header doesn't hash to the stored block hash")
    fields = full_block_fields(raw, raw[:80], row["merkle_root"], None)   # parses exactly, folds to the merkle root
    blk = parse_block(raw)
    txs = [{"txid": t[::-1].hex()} for t in blk["txids"]]
    txs[0]["hex"] = blk["txs"][0].hex()
    facts = coinbase_facts({"tx": txs, "merkleroot": row["merkle_root"]})  # stripped coinbase hashes to its txid
    if not facts or not facts.get("coinbase_tx"):
        raise ValueError("no coinbase in the block")
    if row.get("coinbase_txid") and facts["coinbase_txid"] != row["coinbase_txid"]:
        raise ValueError("the coinbase txid isn't the stored one")
    return {"block_hash": row["block_hash"], **facts,
            "header": {"block_hash": row["block_hash"], "size": fields["size"], "weight": fields["weight"],
                       "transactions": fields["tx_count"]}}


def fill_coinbase(store: Any, blocks_dir: Optional[str] = None, dry_run: bool = False, log: logging.Logger = logger,
                  read_block: Optional[Callable[[int, str], Optional[bytes]]] = None) -> Dict[str, Any]:
    """Coinbase data for stale blocks (in `blocks` and/or `stale_blocks`) from the dataset's block files.
    Returns the summary."""
    if read_block is None:
        if not blocks_dir:
            raise ValueError("fill_coinbase needs blocks_dir or read_block")
        read_block = block_dir_reader(blocks_dir)
    s: Dict[str, Any] = {"dry_run": dry_run, "missing": 0, "filled": [], "not_in_dataset": [], "failed": [],
                         "block_fetch_failed": []}
    for row in store.stale_blocks_missing_coinbase():
        s["missing"] += 1
        ref = {"height": row["height"], "block_hash": row["block_hash"]}
        try:
            raw = read_block(row["height"], row["block_hash"])
        except BlockFetchFailed as e:
            s["block_fetch_failed"].append(dict(ref, reason=str(e)))
            log.warning("Stale block %s at %d: block file couldn't be read, skipped until the next run: %s",
                        row["block_hash"], row["height"], e)
            continue
        if raw is None:
            s["not_in_dataset"].append(ref)
            log.warning("Stale block %s at %d: not in the dataset", row["block_hash"], row["height"])
            continue
        try:
            doc = coinbase_doc(raw, row)
        except (ValueError, IndexError) as e:
            s["failed"].append(dict(ref, reason=str(e)))
            log.warning("Stale block %s at %d: dataset block fails a check, not stored: %s", row["block_hash"],
                        row["height"], e)
            continue
        if not dry_run:
            header = doc.pop("header")
            store.fill_block_coinbase([doc])
            store.fill_block_headers([header])
            if hasattr(store, "fill_stale_coinbase"):
                store.fill_stale_coinbase([doc])
        s["filled"].append(ref)
        log.info("Stale block %s at %d: coinbase data %s from the dataset", row["block_hash"], row["height"],
                 "checked (dry run)" if dry_run else "stored")
    return s


def _postgres_store() -> Any:
    # integrations/__init__.py connects to the configured store and to RabbitMQ at import; this needs neither, so
    # load the store module on its own.
    path = pathlib.Path(__file__).resolve().parent / "integrations" / "store.py"
    spec = importlib.util.spec_from_file_location("stale_import_store", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PostgresStore.from_env()


def main(argv: Optional[List[str]] = None) -> int:
    p = argparse.ArgumentParser(prog="python -m stale_import", description=__doc__.split("\n\n")[0])
    p.add_argument("--csv", help="stale-blocks.csv from github.com/bitcoin-data/stale-blocks (the import)")
    p.add_argument("--fetch", action="store_true",
                   help="instead of --csv/--blocks-dir: read the dataset from STALE_BLOCKS_DATASET_URL over HTTPS")
    p.add_argument("--listed", action="store_true",
                   help="start from the dataset: every listed block we don't know, also one no collected template built "
                        "on (stored with first_seen NULL); no scan of every template")
    p.add_argument("--recent", type=int, help="only the last N template heights (from the tip + 1 - N)")
    p.add_argument("--coinbase-fill", action="store_true",
                   help="instead of the import: coinbase data for stale blocks in blocks, from --blocks-dir")
    p.add_argument("--blocks-dir", help="its blocks/ directory (<height>-<hash>.bin), for full blocks")
    p.add_argument("--dry-run", action="store_true", help="validate and report, store nothing")
    p.add_argument("--from-height", type=int, help="lowest template height to read (default: above the first block)")
    p.add_argument("--to-height", type=int, help="highest template height to read (default: above the tip)")
    p.add_argument("--chunk", type=int, default=CHUNK_HEIGHTS, help="template heights per query")
    args = p.parse_args(argv)
    if args.coinbase_fill and not args.blocks_dir and not args.fetch:
        p.error("--coinbase-fill needs --blocks-dir or --fetch")
    if not args.coinbase_fill and not args.csv and not args.fetch:
        p.error("--csv or --fetch is required (or --coinbase-fill)")
    if args.fetch and (args.csv or args.blocks_dir):
        p.error("--fetch replaces --csv and --blocks-dir")
    if args.recent is not None and (args.recent < 1 or args.from_height is not None):
        p.error("--recent needs N >= 1 and no --from-height")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s", stream=sys.stderr)
    store = _postgres_store()
    if args.coinbase_fill:
        read_block = block_fetcher(os.getenv("STALE_BLOCKS_DATASET_URL", DATASET_URL).rstrip("/") + "/") if args.fetch else None
        summary = fill_coinbase(store, args.blocks_dir, args.dry_run, read_block=read_block)
        print(json.dumps(summary, indent=2, default=str))
        return 1 if summary["block_fetch_failed"] else 0
    read_block = None
    if args.fetch:
        base = os.getenv("STALE_BLOCKS_DATASET_URL", DATASET_URL).rstrip("/") + "/"
        dataset, read_block = fetch_dataset(base), block_fetcher(base)
        logger.info("Dataset: %d rows from %s", len(dataset), base)
    else:
        dataset = read_dataset(args.csv)
    from_height = args.from_height
    if args.recent is not None:
        tip = store.block_height_range()[1]
        from_height = None if tip is None else tip + 1 - args.recent
    from analytics.pool_identification import identify_pool_from_data
    pools = {p.get("id"): p for p in store.load_pools()}
    identify = (lambda script, addresses: identify_pool_from_data(pools, script, addresses)) if pools else None
    if not pools:
        logger.warning("No pool definitions in the pools table: full blocks are stored as Unknown")
    summary = run(store, dataset, args.blocks_dir, args.dry_run, from_height, args.to_height, args.chunk, identify,
                  listed=args.listed, read_block=read_block)
    print(json.dumps(summary, indent=2, default=str))
    return 1 if summary["block_fetch_failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
