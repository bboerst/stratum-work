"""Template resolver, positions 1-15 (stratum-work#180 slice 4, #95): which transactions sit at positions 1-15 of each
template, read from its first four merkle branches against our recorded mempool (mempool_txs, mempool_tx_inputs).
Results go to template_decodes / template_decode_heights (db/migrations/20261201000001_template_decodes.sql).

What a branch commits to (position 0 is the coinbase; H = double SHA-256 over internal-byte-order txids):
  branch 0 = the txid at position 1;          branch 1 = H(p2 || p3);
  branch 2 = H(H(p4 || p5) || H(p6 || p7));   branch 3 = the merkle root of p8..p15.
Branch 0 needs no mempool: it IS the txid. Branches 1-3 are hashes, so they are read by guessing: candidate transactions
from our mempool, ordered the way block assemblers order them, tried level by level until one reproduces the branch
exactly. A stored position is therefore always hash-verified; a level that doesn't match means only that our guess
didn't, never anything about the pool (the transaction may be one we never saw, or ordered differently).

Candidates at time t: mempool rows alive at t (first_seen <= t < removed_at, removed_at NULL = still there), highest
ancestor score recorded at entry first (ancestor_fees / ancestor_size, else the row's own fee rate; ties by txid), each
preceded by its unconfirmed ancestors alive at t (deepest first, then by txid) unless already listed, as Bitcoin Core
builds a block. Transactions of the block the template builds on (h - 1), mined in it or conflicting with it, are left
out, as candidates and as inserted ancestors: the recorder closes their rows when it sees that block, a moment after
the pools did, so they still look alive at the template's first receive time.
Searched per level, given the levels before it:
  positions 2-3:   every ordered pair of the first N_PAIR candidates (position 1 excluded);
  positions 4-7:   every ordered choice of 4 from the next N4 unused candidates;
  positions 8-15:  every choice of 8 from the next N8 unused candidates, kept in candidate order.
A level is tried only when the template has a full subtree there (at least level + 2 branches), so no duplicated
leaves. The levels are read in order and stop at the first that doesn't match: positions 1, 1-3, 1-7 or 1-15.

Work is shared: templates with the same parent, height, first four branches and branch count carry the same positions
1-15, so each such SET is read once, against the mempool at the earliest receive time of any template carrying it.
(Templates differing only in a branch count above 5 have the same positions 1-15 too, but are read apart, each at its
own first arrival, as the research decoder this reproduces does: the read time changes which candidates are tried) (about 12 template runs share a set; roughly 80 sets per height). Reading the mempool at a time scans
every chunk a row alive then can be in, whatever the time range, so one read (the best-scored rows alive at some time
in the range, more if they run out) serves a batch of consecutive heights.

A height is read once its receive window has closed (height_window(), 2 hours after the block at h), over the
non-empty templates of h received in that window on a Bitcoin block at h - 1 we know (bitcoin_parents). Each read
replaces the height's rows: idempotent. The backend reads, every INTERVAL_S, every height of the last LOOKBACK
below the tip that isn't read yet (RESOLVER_ENABLED; off by default). Older heights:

    python -m resolver --backfill [--from-height H] [--to-height H]          # write to the database
    python -m resolver --backfill --from-height H --to-height H --out f.tsv  # read only: rows to a file

Connects like the backend (PG_HOST, PG_PORT, PG_DATABASE, PG_USER, PG_PASSWORD, PG_SSLMODE, PG_SSLROOTCERT); writing
needs the stratum_backend role, --out only SELECT on the tables read.
"""
from __future__ import annotations

import argparse
import ctypes
import gc
import hashlib
import importlib.util
import itertools
import json
import logging
import os
import pathlib
import resource
import subprocess
import sys
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple

N_PAIR, N4, N8 = 40, 10, 12          # candidates searched for positions 2-3, 4-7, 8-15
NCAND = N_PAIR + N4 + N8 + 1          # candidates listed per set
LOOKBACK = 144                        # heights below the tip checked each run (a day)
BATCH = 6                             # consecutive heights per mempool read
INTERVAL_S = 3600                     # seconds between the backend's runs

logger = logging.getLogger("backend.resolver")

_LIBC_UNSET = object()
_libc_trim: Any = _LIBC_UNSET
_libc_lock = threading.Lock()


def current_rss_mb(statm_path: str = "/proc/self/statm") -> Optional[float]:
    """Current resident set size in MiB from Linux /proc/self/statm, or None when unavailable."""
    try:
        with open(statm_path, "r", encoding="ascii") as f:
            parts = f.read().split()
        if len(parts) < 2:
            return None
        pages = int(parts[1])
        page_size = os.sysconf("SC_PAGE_SIZE")
        if pages < 0 or page_size <= 0:
            return None
        return round(pages * page_size / (1024 * 1024), 1)
    except (OSError, ValueError, AttributeError):
        return None


def _load_malloc_trim() -> Optional[Callable[[int], int]]:
    try:
        libc = ctypes.CDLL("libc.so.6")
        fn = libc.malloc_trim
    except (OSError, AttributeError):
        return None
    fn.argtypes = [ctypes.c_size_t]
    fn.restype = ctypes.c_int
    return fn


def malloc_trim(libc: Any = None) -> bool:
    """Return freed heap pages to the OS via glibc malloc_trim(0); safe no-op when unavailable."""
    if libc is not None:
        fn = getattr(libc, "malloc_trim", None)
        if fn is None:
            return False
        try:
            return bool(fn(0))
        except (OSError, TypeError, ValueError):
            return False
    global _libc_trim
    if _libc_trim is _LIBC_UNSET:
        with _libc_lock:
            if _libc_trim is _LIBC_UNSET:
                _libc_trim = _load_malloc_trim()
    if _libc_trim is None:
        return False
    try:
        return bool(_libc_trim(0))
    except (OSError, TypeError, ValueError):
        return False


def _release_memory() -> bool:
    """Collect cyclic references and return freed glibc heap pages after heavy batch work."""
    gc.collect()
    return malloc_trim()


def release_memory() -> bool:
    """Collect cyclic references and return freed glibc heap pages to the OS."""
    return _release_memory()

# A mempool row as the candidate list needs it: (txid, first_seen, removed_at, ancestor_count, ...). Rows are given
# in candidate order (highest score first, ties by txid).
Row = Tuple[Any, ...]
# Parents of a row, keyed (txid, first_seen): [(parent txid, parent first_seen, parent removed_at)].
Parents = Dict[Tuple[bytes, Any], List[Tuple[bytes, Any, Any]]]


def H(a: bytes, b: bytes) -> bytes:
    return hashlib.sha256(hashlib.sha256(a + b).digest()).digest()


def root(xs: Sequence[bytes]) -> bytes:
    xs = list(xs)
    while len(xs) > 1:
        xs = [H(xs[i], xs[i + 1]) for i in range(0, len(xs), 2)]
    return xs[0]


def alive(first_seen: Any, removed_at: Any, t: Any) -> bool:
    """The recorder's rule: in the mempool from first_seen until removed_at (NULL: still there)."""
    return first_seen <= t and (removed_at is None or t < removed_at)


def ancestors(parents: Parents, key: Tuple[bytes, Any], t: Any) -> List[bytes]:
    """The alive-at-t ancestors of row `key`, deepest first, then by txid."""
    depth: Dict[bytes, int] = {}

    def walk(k: Tuple[bytes, Any], d: int) -> None:
        for ptx, pfs, prm in parents.get(k, ()):
            if alive(pfs, prm, t) and depth.get(ptx, -1) < d:
                depth[ptx] = d
                walk((ptx, pfs), d + 1)
    walk(key, 1)
    return [tx for tx, _ in sorted(depth.items(), key=lambda kv: (-kv[1], kv[0]))]


class Exhausted(Exception):
    """The rows given ran out before the candidate list was full, and more rows exist: fetch more."""


def candidates(rows: Sequence[Row], t: Any, parents: Parents, exclude: Set[bytes] = frozenset(), n: int = NCAND,
               complete: bool = True, exclude_ancestors: bool = True) -> List[bytes]:
    """The first n candidates at t (txids). `rows` in candidate order; `complete` False means rows beyond the last
    exist, so running out of rows before n raises Exhausted. `exclude`: txids that can't be in the template (block
    h - 1's); `exclude_ancestors` applies it to inserted ancestors too."""
    out: List[bytes] = []
    listed: Set[bytes] = set()
    for r in rows:
        txid, fs, rm = r[0], r[1], r[2]
        if not alive(fs, rm, t) or txid in exclude:
            continue
        for ptx in ancestors(parents, (txid, fs), t):
            if ptx not in listed and not (exclude_ancestors and ptx in exclude):
                listed.add(ptx)
                out.append(ptx)
        if txid not in listed:
            listed.add(txid)
            out.append(txid)
        if len(out) >= n:
            return out[:n]
    if not complete:
        raise Exhausted()
    return out


def scanned(rows: Sequence[Row], t: Any, exclude: Set[bytes] = frozenset(), n: int = NCAND,
            complete: bool = True) -> List[Row]:
    """The rows candidates() can reach at t: the first n alive, not excluded, ignoring ancestors (inserted ancestors
    only fill the list sooner). Their parents are what candidates() needs."""
    out = []
    for r in rows:
        if alive(r[1], r[2], t) and r[0] not in exclude:
            out.append(r)
            if len(out) >= n:
                return out
    if not complete:
        raise Exhausted()
    return out


def decode(branches: Sequence[bytes], nb: int, ids: Sequence[bytes]) -> List[bytes]:
    """Positions 1.. of a template with merkle branches `branches` (at least its first min(nb, 4)) and nb branches in
    all, from candidates `ids` in order: the txids at positions 1, 1-3, 1-7 or 1-15, each level hash-verified."""
    if nb < 1 or not branches:
        return []
    found = [branches[0]]
    used = {branches[0]}
    # positions 2-3
    if nb < 3 or len(branches) < 2:
        return found
    pool = [x for x in ids if x not in used][:N_PAIR]
    hit = next(((a, b) for a in pool for b in pool if a != b and H(a, b) == branches[1]), None)
    if not hit:
        return found
    found += hit
    used |= set(hit)
    # positions 4-7
    if nb < 4 or len(branches) < 3:
        return found
    pool = [x for x in ids if x not in used][:N4]
    pairs = {(a, b): H(a, b) for a in pool for b in pool if a != b}
    hit = None
    for (a, b), hab in pairs.items():
        for (c, d), hcd in pairs.items():
            if len({a, b, c, d}) == 4 and H(hab, hcd) == branches[2]:
                hit = (a, b, c, d)
                break
        if hit:
            break
    if not hit:
        return found
    found += hit
    used |= set(hit)
    # positions 8-15
    if nb < 5 or len(branches) < 4:
        return found
    pool = [x for x in ids if x not in used][:N8]
    hit = next((c for c in itertools.combinations(pool, 8) if root(c) == branches[3]), None)
    if hit:
        found += hit
    return found


def split_branches(raw: bytes) -> List[bytes]:
    return [bytes(raw[i:i + 32]) for i in range(0, len(raw), 32)]


# --- a batch of heights ---------------------------------------------------------------------------------------------
def resolve_batch(store: Any, h_from: int, h_to: int, exclude_ancestors: bool = True) -> Dict[str, Any]:
    """Read every set of heights [h_from, h_to] against one mempool read. Returns {"heights": {height: (templates,
    [rows for template_decodes])}, "stats"}; nothing is written."""
    t_start, cpu_start = time.monotonic(), time.process_time()
    t0 = time.monotonic()
    sets = store.resolver_sets(h_from, h_to)  # [(height, prev_hash, parent, branches, branch_count, t, templates)]
    db = {"sets_s": time.monotonic() - t0, "rows_s": 0.0, "parents_s": 0.0}
    heights: Dict[int, Tuple[int, List[tuple]]] = {h: (0, []) for h in range(h_from, h_to + 1)}
    for s in sets:
        heights[s[0]] = (heights[s[0]][0] + s[6], heights[s[0]][1])
    rows: List[tuple] = []
    reads = 0
    if sets:
        t_lo, t_hi = min(s[5] for s in sets), max(s[5] for s in sets)
        block_parents = sorted({s[2] for s in sets})
        limit = min(store.RESOLVER_ROWS_PER_HEIGHT * (h_to - h_from + 1), store.RESOLVER_ROWS_MAX)
        while True:
            t0 = time.monotonic()
            rows = store.resolver_mempool_rows(t_lo, t_hi, limit, block_parents)
            db["rows_s"] += time.monotonic() - t0
            reads += 1
            # at the cap, the rows read stand in for all: a set that runs out gets fewer candidates (its
            # `candidates` says how many), never wrong ones, as the rows are the best-scored
            complete = len(rows) < limit or limit >= store.RESOLVER_ROWS_MAX
            capped = complete and len(rows) >= limit
            by_parent: Dict[bytes, Set[bytes]] = {}
            for r in rows:
                if r[4] is not None:
                    by_parent.setdefault(r[4], set()).add(r[0])
            try:
                reach: Dict[Tuple[bytes, Any], tuple] = {}
                for s in sets:
                    for r in scanned(rows, s[5], by_parent.get(s[2], frozenset()), complete=complete):
                        reach[(r[0], r[1])] = r
                break
            except Exhausted:
                rows = []
                by_parent = {}
                reach = {}
                limit = min(limit * 4, store.RESOLVER_ROWS_MAX)
        t0 = time.monotonic()
        links = store.resolver_parents(sorted(k for k, r in reach.items() if (r[3] or 0) > 1), t_lo, block_parents)
        db["parents_s"] += time.monotonic() - t0
        parents: Parents = {}
        for ctx, cfs, ptx, pfs, prm, pbh in links:
            parents.setdefault((ctx, cfs), []).append((ptx, pfs, prm))
            if pbh is not None:
                by_parent.setdefault(pbh, set()).add(ptx)
        for s in sets:
            height, prev_hash, parent, raw, nb, t, n = s
            ids = candidates(rows, t, parents, by_parent.get(parent, frozenset()), exclude_ancestors=exclude_ancestors)
            found = decode(split_branches(raw), nb, ids)
            heights[height][1].append((height, prev_hash, raw, nb, t, n, len(ids), len(found), b"".join(found)))
    stats = {"from_height": h_from, "to_height": h_to, "sets": len(sets), "templates": sum(s[6] for s in sets),
             "mempool_rows": len(rows), "mempool_reads": reads,
             "rows_capped": bool(sets) and capped, "parent_links": len(links) if sets else 0,
             **{k: round(v, 3) for k, v in db.items()}, "db_s": round(sum(db.values()), 3),
             "cpu_s": round(time.process_time() - cpu_start, 3), "wall_s": round(time.monotonic() - t_start, 3),
             "rss_mb": current_rss_mb(),
             "max_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)}
    return {"heights": heights, "stats": stats}


def batches(heights: Iterable[int], size: int) -> List[Tuple[int, int]]:
    """Sorted heights as closed ranges of consecutive heights, each at most `size` long."""
    out: List[Tuple[int, int]] = []
    for h in sorted(set(heights)):
        if out and out[-1][1] == h - 1 and h - out[-1][0] < size:
            out[-1] = (out[-1][0], h)
        else:
            out.append((h, h))
    return out


def resolve(store: Any, heights: Iterable[int], batch: int = BATCH,
            write: Optional[Callable[[int, int, List[tuple]], None]] = None,
            log: logging.Logger = logger) -> List[Dict[str, Any]]:
    """resolve_batch() over `heights` in batches of consecutive heights; each height written on its own
    (store.replace_template_decodes, or `write`)."""
    write = write or store.replace_template_decodes
    stats = []
    for a, b in batches(heights, batch):
        r = rows = None
        try:
            r = resolve_batch(store, a, b)
            for h in range(a, b + 1):
                templates, rows = r["heights"][h]
                write(h, templates, rows)
            st = r["stats"]
            full = sum(1 for h in r["heights"].values() for x in h[1] if x[7] == 15)
        finally:
            r = rows = None
            _release_memory()
        st["rss_mb"] = current_rss_mb()
        rss_note = f", rss {st['rss_mb']:.0f} MB" if st["rss_mb"] is not None else ""
        log.info("Resolver heights %d-%d: %d sets (%d full), %d templates, %d mempool rows in %d read(s); db %.2f s "
                 "(sets %.2f, mempool %.2f, parents %.2f), cpu %.2f s, wall %.2f s%s, max rss %.0f MB", a, b, st["sets"],
                 full, st["templates"], st["mempool_rows"], st["mempool_reads"], st["db_s"], st["sets_s"],
                 st["rows_s"], st["parents_s"], st["cpu_s"], st["wall_s"], rss_note, st["max_rss_mb"])
        if st["rows_capped"]:
            log.warning("Resolver heights %d-%d: mempool read capped at %d rows; some sets got fewer candidates",
                        a, b, st["mempool_rows"])
        stats.append(st)
    return stats


class Resolver:
    """The backend's schedule: every `interval_s` (and once at start), every height of the last `lookback` below
    the tip whose window has closed and that isn't read yet, in batches of up to `batch` consecutive heights (a
    mempool read costs about the same for one height or several, so an hourly run reads about six at once). Its own
    thread and store (connection), never the block processor's."""

    def __init__(self, store: Any, lookback: int = LOOKBACK, batch: int = BATCH, interval_s: float = INTERVAL_S,
                 log: logging.Logger = logger, on_progress: Optional[Callable[[int], None]] = None):
        self.store, self.lookback, self.batch, self.interval_s = store, lookback, batch, interval_s
        self.log, self.on_progress = log, on_progress

    def run_once(self) -> int:
        due = self.store.resolver_heights_due(self.lookback)
        if due:
            resolve(self.store, due, self.batch, log=self.log)
            if self.on_progress:
                self.on_progress(due[-1])
        return len(due)

    def run_forever(self) -> None:
        while True:
            try:
                self.run_once()
            except Exception as e:
                self.log.error("Resolver failed (retried on the next run): %s", e)
            time.sleep(self.interval_s)


class SubprocessResolver:
    """Runs each scheduled resolver cycle in a short-lived child process (`python -m resolver --run-due`) so the OS
    reclaims 100% of the batch's pages (pymalloc arenas, glibc heaps, THPs) when the child exits instead of retaining
    fragmented memory in the long-lived backend process."""

    def __init__(self, lookback: int = LOOKBACK, batch: int = BATCH, interval_s: float = INTERVAL_S,
                 log: logging.Logger = logger, on_progress: Optional[Callable[[int], None]] = None,
                 python_executable: Optional[str] = None, runner: Callable[..., Any] = subprocess.run,
                 cwd: Optional[str] = None):
        self.lookback, self.batch, self.interval_s = lookback, batch, interval_s
        self.log, self.on_progress = log, on_progress
        self.python_executable = python_executable or sys.executable
        self.runner = runner
        self.cwd = cwd or str(pathlib.Path(__file__).resolve().parent)

    def _command(self) -> List[str]:
        return [
            self.python_executable, "-m", "resolver", "--run-due",
            "--lookback", str(self.lookback),
            "--batch", str(self.batch),
        ]

    def run_once(self) -> int:
        proc = self.runner(
            self._command(),
            cwd=self.cwd,
            stdout=subprocess.PIPE,
            stderr=None,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"resolver subprocess exited with code {proc.returncode}")
        raw = (proc.stdout or "").strip()
        if not raw:
            raise RuntimeError("resolver subprocess produced empty output")
        data = json.loads(raw)
        due = int(data.get("due", 0))
        highest = data.get("highest_height")
        if highest is not None and self.on_progress:
            self.on_progress(int(highest))
        if due:
            parent_rss = current_rss_mb()
            rss_note = f", parent rss {parent_rss:.0f} MB" if parent_rss is not None else ""
            self.log.info("Resolver subprocess finished: %d height(s) up to %s%s", due, highest, rss_note)
        return due

    def run_forever(self) -> None:
        while True:
            try:
                self.run_once()
            except Exception as e:
                self.log.error("Resolver failed (retried on the next run): %s", e)
            time.sleep(self.interval_s)


# --- CLI -----------------------------------------------------------------------------------------------------------
def _postgres_store() -> Any:
    # integrations/__init__.py connects to the configured store and to RabbitMQ at import; this needs neither.
    path = pathlib.Path(__file__).resolve().parent / "integrations" / "store.py"
    spec = importlib.util.spec_from_file_location("resolver_store", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PostgresStore.from_env()


def tsv_writer(f) -> Callable[[int, int, List[tuple]], None]:
    """Rows as tab-separated text (hashes in hex, internal byte order): height, prev_hash, branches, branch_count,
    received_at, templates, candidates, resolved, txids."""
    def write(height: int, templates: int, sets: List[tuple]) -> None:
        for s in sets:
            f.write("\t".join(x.hex() if isinstance(x, bytes) else str(x) for x in s) + "\n")
        f.flush()
    return write


def main(argv: Optional[List[str]] = None, store: Any = None) -> int:
    p = argparse.ArgumentParser(prog="python -m resolver", description=__doc__.split("\n\n")[0])
    p.add_argument("--backfill", action="store_true", help="read heights [--from-height, --to-height]")
    p.add_argument("--run-due", action="store_true", help="read every due height of the last --lookback below the tip")
    p.add_argument("--lookback", type=int, default=LOOKBACK,
                   help=f"heights below the tip checked with --run-due (default {LOOKBACK})")
    p.add_argument("--from-height", type=int, help="first height (default: the highest closed height - LOOKBACK)")
    p.add_argument("--to-height", type=int, help="last height (default: the highest whose window has closed)")
    p.add_argument("--batch", type=int, default=BATCH, help=f"heights per mempool read (default {BATCH})")
    p.add_argument("--out", help="write rows to this file (tab-separated) instead of the database")
    args = p.parse_args(argv)
    if args.backfill == args.run_due or (args.run_due and args.out):
        p.print_help(sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s", stream=sys.stderr)
    owned_store = store is None
    store = store or _postgres_store()
    try:
        if args.run_due:
            due = store.resolver_heights_due(args.lookback)
            stats = resolve(store, due, args.batch) if due else []
            print(json.dumps({
                "due": len(due),
                "highest_height": due[-1] if due else None,
                "batches": len(stats),
                "sets": sum(s["sets"] for s in stats),
                "db_s": round(sum(s["db_s"] for s in stats), 1),
                "cpu_s": round(sum(s["cpu_s"] for s in stats), 1),
                "rss_mb": stats[-1]["rss_mb"] if stats else current_rss_mb(),
                "max_rss_mb": max((s["max_rss_mb"] for s in stats), default=0),
            }, indent=2))
            return 0
        hi = store.template_set_height_bounds()[1]
        h_to = args.to_height if args.to_height is not None else hi
        h_from = args.from_height if args.from_height is not None else (h_to - LOOKBACK if h_to is not None else None)
        if h_from is None or h_to is None or h_to < h_from:
            print(json.dumps({"heights": 0, "note": "nothing to read", "from_height": h_from, "to_height": h_to}))
            return 0
        if hi is None or h_to > hi:
            print(f"--to-height {h_to} is above the highest closed height ({hi}): its templates may still arrive",
                  file=sys.stderr)
            return 2
        if args.out:
            with open(args.out, "w") as f:
                stats = resolve(store, range(h_from, h_to + 1), args.batch, write=tsv_writer(f))
        else:
            stats = resolve(store, range(h_from, h_to + 1), args.batch)
        print(json.dumps({"from_height": h_from, "to_height": h_to, "batches": len(stats),
                          "sets": sum(s["sets"] for s in stats), "db_s": round(sum(s["db_s"] for s in stats), 1),
                          "cpu_s": round(sum(s["cpu_s"] for s in stats), 1),
                          "rss_mb": stats[-1]["rss_mb"] if stats else current_rss_mb(),
                          "max_rss_mb": max((s["max_rss_mb"] for s in stats), default=0)}, indent=2))
        return 0
    finally:
        if owned_store and hasattr(store, "close"):
            store.close()


if __name__ == "__main__":
    sys.exit(main())
