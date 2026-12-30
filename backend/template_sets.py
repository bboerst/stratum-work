"""Transaction-set facts per height (template_set_heights, template_set_feeds, template_set_pairs;
db/migrations/20261120000002_template_sets.sql), from which the web derives template providers at read time
(/api/template-providers, docs/methodology.md "Template providers").

Per height h, over the non-empty templates of h received inside h's window (template_height_windows) on the Bitcoin
block at h - 1 we know (bitcoin_parents):
  node    = (feed, pool paid): sources.name, and the pool the template's coinbase pays or names, identified like a
            block's (pool_identification.identify_pool_from_data: the first pool in list order that owns any of the
            output addresses, else the scriptSig against their tags). The coinbase is reassembled with the extranonce2
            repair of analytics/invalid_coinbase_no_merkle.py; one that doesn't parse is unidentified (pool NULL).
  set     = the template's merkle branches, exact bytes (compared as their sha256, computed in the read so only 32
            bytes per template travel; a collision would need a sha256 collision).
  stored  = per node: distinct sets, templates, first / last receive time, matched_block (whether any counted template
            of that node carried exactly the active chain block's non-empty merkle_branches); per pair of nodes: the
            sets both received. Nothing else: which nodes share a template provider or which provider gets a block's
            credit is judged when the web reads these counts.
  value   = per node: the coinbase output total (subsidy + fees, sats) of its last template from a timeable source
            received before the active chain's block at h arrived (blocks.seen_at), with that template's receive time
            (docs/methodology.md "Fee revenue"; compared across operators by the web). None without an arrival time,
            such a template, or a coinbase that parses.

A height is filled once its window has closed (2 hours after the block at h arrived, height_window()), so no template
for it can still arrive. Every fill recomputes its heights whole (delete + insert): idempotent.

The backend fills, after each new block, every height of the last LOOKBACK below the tip whose window has closed and
that isn't filled yet (so an outage up to LOOKBACK blocks heals itself). With TEMPLATE_SETS_BACKFILL it also walks
history in the background, one chunk per cycle after that live work, down from the lowest counted height to the
lowest stored block, resuming after a restart and stopping when done (TemplateSetsFiller). Heights above the lowest
counted one that are still uncounted (an older, partial backfill; a longer outage), or a re-count after the pool
list changed, are the manual backfill's:

    python -m template_sets --backfill [--from-height 846720] [--to-height 976000] [--chunk 144]

walks [from, to] (default: the lowest stored block to the highest height whose window has closed) in height chunks,
logging each, and prints a JSON summary. Connects like the backend (PG_HOST, PG_PORT, PG_DATABASE, PG_USER,
PG_PASSWORD, PG_SSLMODE, PG_SSLROOTCERT), as a user in the stratum_backend role.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import itertools
import json
import logging
import pathlib
import sys
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from resolver import release_memory

LOOKBACK = 1008        # heights below the tip checked after each block (a week)
CHUNK = 144            # heights per read (backfill)
FILLER_CHUNK = 24      # heights per read in the backend (a deploy's first run counts up to LOOKBACK in these)
BACKFILL_PAUSE_S = 5   # in-process history walk: seconds between its chunks (TEMPLATE_SETS_BACKFILL)

logger = logging.getLogger("backend.template_sets")


# --- addresses ------------------------------------------------------------------------------------------------------
# The address Bitcoin Core's getblock gives an output (scriptPubKey.address), which is what a block's pool is matched
# on: P2PKH, P2SH, and witness programs (v0 bech32; v1+ bech32m). Bare pubkeys, multisig and OP_RETURN have none.
_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"


def _base58check(payload: bytes) -> str:
    data = payload + hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    n, out = int.from_bytes(data, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = _B58[r] + out
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + out


def _polymod(values: Iterable[int]) -> int:
    gen = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)
    chk = 1
    for v in values:
        b = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for i in range(5):
            chk ^= gen[i] if (b >> i) & 1 else 0
    return chk


def _segwit_address(version: int, program: bytes, hrp: str = "bc") -> str:
    acc, bits, data = 0, 0, [version]
    for b in program:                      # 8-bit to 5-bit groups
        acc, bits = (acc << 8) | b, bits + 8
        while bits >= 5:
            bits -= 5
            data.append((acc >> bits) & 31)
    if bits:
        data.append((acc << (5 - bits)) & 31)
    const = 1 if version == 0 else 0x2BC830A3   # bech32 (BIP173) for v0, bech32m (BIP350) after
    hrp_exp = [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]
    pm = _polymod(hrp_exp + data + [0] * 6) ^ const
    return hrp + "1" + "".join(_B32[d] for d in data + [(pm >> 5 * (5 - i)) & 31 for i in range(6)])


def script_address(script: bytes) -> Optional[str]:
    """The mainnet address of an output script, as Bitcoin Core names it, or None when it has none."""
    s = bytes(script)
    if len(s) == 25 and s[:3] == b"\x76\xa9\x14" and s[23:] == b"\x88\xac":
        return _base58check(b"\x00" + s[3:23])
    if len(s) == 23 and s[:2] == b"\xa9\x14" and s[22] == 0x87:
        return _base58check(b"\x05" + s[2:22])
    if 4 <= len(s) <= 42 and (s[0] == 0 or 0x51 <= s[0] <= 0x60) and s[1] == len(s) - 2:
        version = 0 if s[0] == 0 else s[0] - 0x50
        program = s[2:]
        if version == 0 and len(program) not in (20, 32):
            return None
        return _segwit_address(version, program)
    return None


# --- the pool a template pays ---------------------------------------------------------------------------------------
_modules: Dict[str, Any] = {}


def _analytics(name: str) -> Any:
    """backend/analytics/<name>.py, loaded by path: the same code the block path runs, without importing the analytics
    package (whose plug-ins main.py wires up)."""
    if name not in _modules:
        path = pathlib.Path(__file__).resolve().parent / "analytics" / f"{name}.py"
        spec = importlib.util.spec_from_file_location(f"template_sets_{name}", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _modules[name] = module
    return _modules[name]


def coinbase_value(coinbase1: str, extranonce1: str, extranonce2_length: int, coinbase2: str) -> Optional[int]:
    """The total output value (sats) of a template's coinbase, reassembled like coinbase_payer's, or None when it
    doesn't parse."""
    tx, _ = _analytics("invalid_coinbase_no_merkle").reassemble_coinbase(coinbase1, extranonce1, extranonce2_length,
                                                                          coinbase2)
    return None if tx is None else sum(int(out.nValue) for out in tx.vout)


def coinbase_payer(coinbase1: str, extranonce1: str, extranonce2_length: int, coinbase2: str
                   ) -> Optional[Tuple[str, List[str]]]:
    """(scriptSig hex, output addresses by value, highest first) of a template's coinbase, as a block's are given to
    the pool identification (bitcoin_utils.extract_coinbase_data), or None when the coinbase doesn't parse. The order
    doesn't pick the pool: identify_by_address takes the first pool in list order that owns any of them."""
    tx, _ = _analytics("invalid_coinbase_no_merkle").reassemble_coinbase(coinbase1, extranonce1, extranonce2_length,
                                                                          coinbase2)
    if tx is None:
        return None
    addresses, value = [], {}
    for out in tx.vout:
        a = script_address(bytes(out.scriptPubKey))
        if a is not None:
            addresses.append(a)
            value[a] = value.get(a, 0) + int(out.nValue)
    addresses.sort(key=lambda a: value[a], reverse=True)
    return bytes(tx.vin[0].scriptSig).hex(), addresses


class PoolIdentifier:
    """pool_id for a template's coinbase, by the block rule (identify_pool_from_data) over the stored pool list. The
    rule tries the addresses first and the scriptSig's tags only when no address matches, so results are cached per
    address list (few: a pool's payout outputs) and, for the rest, per scriptSig (one per template, mostly: it
    carries the height and extranonce1), each cache cleared when it reaches CACHE_MAX entries."""
    CACHE_MAX = 50_000

    def __init__(self, pool_definitions: Sequence[Dict[str, Any]]):
        self.pools = {p.get("id"): p for p in pool_definitions if p.get("id") is not None}
        self._by_addresses: Dict[Tuple[str, ...], Optional[int]] = {}
        self._by_script_sig: Dict[str, Optional[int]] = {}

    @staticmethod
    def _id(found: Optional[Dict[str, Any]]) -> Optional[int]:
        pid = found.get("id") if found else None
        return int(pid) if pid is not None else None

    def __call__(self, coinbase1: str, extranonce1: str, extranonce2_length: int, coinbase2: str) -> Optional[int]:
        payer = coinbase_payer(coinbase1, extranonce1, extranonce2_length, coinbase2)
        if payer is None:
            return None
        script_sig, addresses = payer
        rule = _analytics("pool_identification")
        key = tuple(addresses)
        if key not in self._by_addresses:
            if len(self._by_addresses) >= self.CACHE_MAX:
                self._by_addresses.clear()
            self._by_addresses[key] = self._id(rule.identify_by_address(self.pools, addresses))
        if self._by_addresses[key] is not None:
            return self._by_addresses[key]
        if script_sig not in self._by_script_sig:
            if len(self._by_script_sig) >= self.CACHE_MAX:
                self._by_script_sig.clear()
            # no address matched: what identify_pool_from_data does next (the tags)
            self._by_script_sig[script_sig] = self._id(rule.identify_pool_from_data(self.pools, script_sig, []))
        return self._by_script_sig[script_sig]


# --- counting -------------------------------------------------------------------------------------------------------
Node = Tuple[str, Optional[int]]


def node_order(n: Node) -> Tuple[str, int]:
    """(feed, pool) order of the stored pairs: unidentified (NULL) first."""
    return n[0], -1 if n[1] is None else n[1]


def count_heights(rows: Iterable[Tuple[Any, ...]], identify: Callable[..., Optional[int]],
                  value: Callable[..., Optional[int]] = coinbase_value
                  ) -> Tuple[Dict[int, int], List[Tuple[Any, ...]], List[Tuple[Any, ...]]]:
    """From template rows (height, feed, set_hash, coinbase1 hex, extranonce1 hex, extranonce2_length, coinbase2 hex,
    received_at[, timing[, block_seen_at[, matched_block]]]), all non-empty: ({height: templates}, feed rows, pair
    rows) in the tables' column order. `timing` (default True) is False for a kind 'vpn' source (timing_source(): its
    receive times include a tunnel): its rows count, but a node's first / last received are over its timeable rows only
    (None when it has none). `block_seen_at` (default None) is when the active chain's block at the height arrived: a
    node's value at the block is value() of its last timeable template received before it (ties: the higher value),
    with that template's receive time; None, None without one. Only that template's coinbase is parsed for its value.
    `matched_block` (default False) is True when the template's merkle_branches equal the active chain block's non-empty
    merkle_branches."""
    per: Dict[int, Dict[Node, Dict[str, Any]]] = {}
    templates: Dict[int, int] = {}
    for height, feed, set_hash, cb1, en1, en2len, cb2, received_at, *rest in rows:
        timing = rest[0] if rest else True
        seen_at = rest[1] if len(rest) > 1 else None
        matched = bool(rest[2]) if len(rest) > 2 else False
        node = (feed, identify(cb1, en1, en2len, cb2))
        templates[height] = templates.get(height, 0) + 1
        n = per.setdefault(height, {}).setdefault(node, {"sets": set(), "templates": 0, "first": None, "last": None,
                                                         "at_block": [], "matched_block": False})
        n["sets"].add(bytes(set_hash))
        n["templates"] += 1
        if matched:
            n["matched_block"] = True
        if timing:
            n["first"] = received_at if n["first"] is None else min(n["first"], received_at)
            n["last"] = received_at if n["last"] is None else max(n["last"], received_at)
            if seen_at is not None and received_at < seen_at:
                at = n["at_block"]
                if not at or received_at > at[0][0]:
                    n["at_block"] = [(received_at, (cb1, en1, en2len, cb2))]
                elif received_at == at[0][0]:
                    at.append((received_at, (cb1, en1, en2len, cb2)))
    feeds, pairs = [], []
    for height in sorted(per):
        nodes = per[height]
        by_set: Dict[bytes, List[Node]] = {}
        for node in sorted(nodes, key=node_order):
            d = nodes[node]
            vals = [v for v in (value(*parts) for _, parts in d["at_block"]) if v is not None]
            at_value = max(vals) if vals else None
            at_received = d["at_block"][0][0] if at_value is not None else None
            feeds.append((height, node[0], node[1], len(d["sets"]), d["templates"], d["first"], d["last"],
                          at_value, at_received, d["matched_block"]))
            for s in d["sets"]:
                by_set.setdefault(s, []).append(node)
        shared: Dict[Tuple[Node, Node], int] = {}
        for holders in by_set.values():
            for a, b in itertools.combinations(holders, 2):     # holders are in node order: a < b
                shared[(a, b)] = shared.get((a, b), 0) + 1
        for (a, b), k in sorted(shared.items(), key=lambda kv: (node_order(kv[0][0]), node_order(kv[0][1]))):
            pairs.append((height, a[0], a[1], b[0], b[1], k))
    return templates, feeds, pairs


def fill(store: Any, h_from: int, h_to: int, identify: Callable[..., Optional[int]]) -> Dict[str, Any]:
    """Count heights [h_from, h_to] and replace their rows. Returns {heights, templates, feeds, pairs, read_s,
    write_s}."""
    t0 = time.monotonic()
    # rows are streamed through the count, never held: memory is the distinct sets per node, not the templates
    templates, feeds, pairs = store.template_set_rows(h_from, h_to, lambda rows: count_heights(rows, identify))
    t1 = time.monotonic()
    # a height whose block at h - 1 isn't stored (yet) can't be counted: it stays uncounted, due again once it is
    parents = store.template_set_parent_heights(h_from, h_to)
    heights = [(h, templates.get(h, 0)) for h in range(h_from, h_to + 1) if h in parents]
    store.replace_template_sets(h_from, h_to, heights, feeds, pairs)
    return {"heights": len(heights), "templates": sum(templates.values()), "feeds": len(feeds), "pairs": len(pairs),
            "read_count_s": round(t1 - t0, 2), "write_s": round(time.monotonic() - t1, 2)}


def chunks(h_from: int, h_to: int, chunk: int = CHUNK) -> List[Tuple[int, int]]:
    """[h_from, h_to] as consecutive closed height ranges of at most `chunk`, lowest first."""
    if chunk <= 0:
        raise ValueError("chunk must be positive")
    return [(a, min(a + chunk - 1, h_to)) for a in range(h_from, h_to + 1, chunk)]


def runs(heights: Iterable[int], chunk: int = CHUNK) -> List[Tuple[int, int]]:
    """Sorted heights as closed ranges of consecutive heights, each at most `chunk` long."""
    out: List[Tuple[int, int]] = []
    for h in sorted(set(heights)):
        if out and out[-1][1] == h - 1 and h - out[-1][0] < chunk:
            out[-1] = (out[-1][0], h)
        else:
            out.append((h, h))
    return out


def backfill(store: Any, h_from: int, h_to: int, identify: Callable[..., Optional[int]], chunk: int = CHUNK,
             log: logging.Logger = logger, clock: Callable[[], float] = time.monotonic) -> Dict[str, Any]:
    """fill() over [h_from, h_to], chunk by chunk."""
    cs = chunks(h_from, h_to, chunk)
    started, total = clock(), {"templates": 0, "feeds": 0, "pairs": 0}
    for i, (a, b) in enumerate(cs, 1):
        t0 = clock()
        s = fill(store, a, b, identify)
        for k in total:
            total[k] += s[k]
        log.info("Template sets backfill %d/%d heights %d-%d: %d templates, %d feed rows, %d pair rows "
                 "(read + count %.1f s, write %.1f s), %.1f s", i, len(cs), a, b, s["templates"], s["feeds"],
                 s["pairs"], s["read_count_s"], s["write_s"], clock() - t0)
    summary = {"from_height": h_from, "to_height": h_to, "chunk": chunk, "chunks": len(cs),
               "templates": total["templates"], "feed_rows": total["feeds"], "pair_rows": total["pairs"],
               "seconds": round(clock() - started, 1)}
    log.info("Template sets backfill done: %s", summary)
    return summary


class TemplateSetsFiller:
    """The backend's schedule. Each cycle, live work first: every height of the last `lookback` below the tip whose
    window has closed and that isn't counted (after each new block, request(), and once at start). Then, with
    `backfill`, ONE older chunk of `backfill_chunk` heights, walking down from the lowest counted height to the floor
    (the lowest stored block + 1: below it no template has a parent we know), and the next cycle follows after
    `backfill_pause_s` instead of waiting for a block, until the floor is reached. The walk keeps no state of its own:
    it starts below the table's lowest height, so a restart resumes where it was (re-counting at most the chunk it
    was in when a run of uncounted heights, e.g. missing parents, lies below). Its own thread and store (connection),
    never the block processor's; one writer at a time with a backfill CLI (replace_template_sets' lock). The pool list
    is re-read from the store on every cycle."""

    def __init__(self, store: Any, lookback: int = LOOKBACK, chunk: int = FILLER_CHUNK, backfill: bool = False,
                 backfill_chunk: int = CHUNK, backfill_pause_s: float = BACKFILL_PAUSE_S,
                 log: logging.Logger = logger, on_progress: Optional[Callable[[int], None]] = None):
        if backfill_chunk <= 0:
            raise ValueError("backfill_chunk must be positive")
        self.store, self.lookback, self.chunk, self.log = store, lookback, chunk, log
        self.backfill, self.backfill_chunk, self.backfill_pause_s = backfill, backfill_chunk, backfill_pause_s
        self.on_progress = on_progress
        self.cursor: Optional[int] = None     # the next history chunk ends here (None: from the table)
        self.backfill_done = not backfill
        self._wake = threading.Event()

    def request(self) -> None:
        self._wake.set()

    def run_live(self, identify: Optional[PoolIdentifier] = None) -> Dict[str, Any]:
        due = self.store.template_set_heights_due(self.lookback)
        if not due:
            return {"heights": 0, "templates": 0}
        identify = identify or PoolIdentifier(self.store.load_pools())
        t0, n, templates = time.monotonic(), 0, 0
        for a, b in runs(due, self.chunk):
            s = fill(self.store, a, b, identify)
            n, templates = n + s["heights"], templates + s["templates"]
        self.log.info("Template sets filled %d heights (%d-%d): %d templates, %.1f s", n, due[0], due[-1], templates,
                      time.monotonic() - t0)
        return {"heights": n, "templates": templates}

    def run_history_chunk(self, identify: Optional[PoolIdentifier] = None) -> Optional[Dict[str, Any]]:
        """One chunk of history below the lowest counted height, or None when the floor is reached (or nothing is
        counted yet: the walk starts below the live work)."""
        if self.backfill_done:
            return None
        lo, _ = self.store.template_set_height_bounds()
        lowest = self.store.template_set_lowest_counted()
        if lo is None or lowest is None:
            return None
        top = (lowest if self.cursor is None else min(self.cursor, lowest)) - 1
        if top < lo:
            self.backfill_done = True
            self.log.info("Template sets history backfill done: counted down to %d", lowest)
            if self.on_progress:
                self.on_progress(lowest)
            return None
        a = max(lo, top - self.backfill_chunk + 1)
        t0 = time.monotonic()
        s = fill(self.store, a, top, identify or PoolIdentifier(self.store.load_pools()))
        self.cursor = a
        if self.on_progress:
            self.on_progress(a)
        self.log.info("Template sets history backfill heights %d-%d: %d templates, %d feed rows, %d pair rows, "
                      "%.1f s; %d heights left to %d", a, top, s["templates"], s["feeds"], s["pairs"],
                      time.monotonic() - t0, a - lo, lo)
        return {**s, "from_height": a, "to_height": top}

    def run_once(self) -> Dict[str, Any]:
        """One cycle: the live heights, then at most one history chunk."""
        identify = None
        had_work = False
        try:
            identify = PoolIdentifier(self.store.load_pools())
            live = self.run_live(identify)
            history = self.run_history_chunk(identify) if not self.backfill_done else None
            had_work = live["heights"] > 0 or history is not None
            return {**live, "history": history}
        finally:
            used_cache = identify is not None and bool(identify._by_addresses or identify._by_script_sig)
            identify = None
            if had_work or used_cache:
                release_memory()

    def run_forever(self) -> None:
        while True:
            try:
                self.run_once()
            except Exception as e:
                self.log.error("Template sets fill failed (retried on the next cycle): %s", e)
            # history pending: the next cycle after a pause (a new block wakes it earlier); else wait for a block
            self._wake.wait(None if self.backfill_done else self.backfill_pause_s)
            self._wake.clear()


# --- CLI -----------------------------------------------------------------------------------------------------------
def _postgres_store() -> Any:
    # integrations/__init__.py connects to the configured store and to RabbitMQ at import; this needs neither.
    path = pathlib.Path(__file__).resolve().parent / "integrations" / "store.py"
    spec = importlib.util.spec_from_file_location("template_sets_store", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PostgresStore.from_env()


def main(argv: Optional[List[str]] = None, store: Any = None) -> int:
    p = argparse.ArgumentParser(prog="python -m template_sets", description=__doc__.split("\n\n")[0])
    p.add_argument("--backfill", action="store_true", help="count heights [--from-height, --to-height]")
    p.add_argument("--from-height", type=int, help="first height (default: the lowest stored block)")
    p.add_argument("--to-height", type=int, help="last height (default: the highest whose window has closed)")
    p.add_argument("--chunk", type=int, default=CHUNK, help=f"heights per read (default {CHUNK})")
    args = p.parse_args(argv)
    if not args.backfill or args.chunk <= 0:
        p.print_help(sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s", stream=sys.stderr)
    store = store or _postgres_store()
    lo, hi = store.template_set_height_bounds()
    h_from = args.from_height if args.from_height is not None else lo
    h_to = args.to_height if args.to_height is not None else hi
    if h_from is None or h_to is None or h_to < h_from:
        print(json.dumps({"chunks": 0, "note": "nothing to count", "from_height": h_from, "to_height": h_to}))
        return 0
    if hi is None or h_to > hi:
        print(f"--to-height {h_to} is above the highest closed height ({hi}): its templates may still arrive",
              file=sys.stderr)
        return 2
    identify = PoolIdentifier(store.load_pools())
    print(json.dumps(backfill(store, h_from, h_to, identify, args.chunk), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
