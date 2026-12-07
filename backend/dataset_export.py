"""Public datasets: write stratum.work's history as static Parquet files plus an index.json (DATASETS.md).

    python -m dataset_export --out DIR [--api-url URL] [--recent-heights 288] [--max-epochs 4] [--settle 6]
                             [--epochs N[-M]]

Tables, partitioned by difficulty epoch (2,016 heights, `<table>/epoch-<N>.parquet`), from the database:
  blocks                 every block stored, with its pool, findings and whether it is on the active chain now
  template_set_heights   the heights whose transaction sets are counted (backend/template_sets.py)
  template_set_feeds     per (height, feed, pool paid): distinct non-empty transaction sets and templates
  template_set_pairs     per (height, node a, node b): the sets both received
and, with --api-url (the site's JSON API: the classification is the site's, never re-derived here):
  provider_epochs, provider_nodes, providers   /api/template-providers/evidence?epoch=N
One file each, rewritten every run:
  stale_blocks, chain_reorgs, pools            from the database
  fork_episodes, fork_episode_pools            /api/forks?range=all (with --api-url)

What each run reads, to bound the load on the database: heights at most our tip - --settle; every partition of the
epochs that hold the last --recent-heights of them; then up to --max-epochs other epochs, those never written first,
then those checked longest ago, so a backfill spreads over runs and old epochs (the coinbase re-analysis, pool names
filled in later, the transaction-set backfill) are re-checked in rotation. One read-only REPEATABLE READ transaction
per epoch, by height range. A file is rewritten only when its rows changed (a hash of the rows in a fixed order, not of
the file bytes) or its table's schema version did; data files are written first and index.json last, each through a
temporary file and a rename.

Masking: the same columns the site's API serves. No template, job id, extranonce, site or replica name: feeds are
pool names, connections are letters (a, b) in the API-derived tables. Pools excluded from the live site are in every
table, as in the API's analysis routes (they publish heights at or below our tip only).

Settings: PG_HOST, PG_PORT, PG_DATABASE, PG_USER (default `export`, a member of stratum_export), PG_PASSWORD,
PG_SSLMODE, PG_SSLROOTCERT, as the backend; DATASET_EXPORT_OUT and DATASET_API_URL for --out and --api-url.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import logging
import os
import pathlib
import sys
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

LOG = logging.getLogger("dataset_export")

INDEX_VERSION = 1
EPOCH_BLOCKS = 2016
DEFAULT_SETTLE = 6
DEFAULT_RECENT_HEIGHTS = 288
DEFAULT_MAX_EPOCHS = 4
API_TIMEOUT_S = 120
API_PAUSE_S = 1.0          # between API requests: the exporter is one polite client
REPEATABLE_READ = 3        # psycopg.IsolationLevel.REPEATABLE_READ (psycopg imported lazily)

# --- tables ----------------------------------------------------------------------------------------------------------
# Each table: its columns as (name, Arrow type name) and a schema version; bump the version when its columns or their
# meaning change, so every file of the table is rewritten.

COLUMNS: Dict[str, List[Tuple[str, str]]] = {
    "blocks": [
        ("height", "int32"), ("block_hash", "string"), ("active", "bool"), ("block_time", "timestamp"),
        ("seen_at", "timestamp"), ("seen_via", "string"), ("pool_id", "int32"), ("pool", "string"),
        ("pool_method", "string"), ("findings", "list<string>"), ("tx_count", "int32"), ("size", "int32"),
        ("weight", "int32"), ("version", "int64"), ("bits", "string"), ("nonce", "int64"), ("difficulty", "float64"),
        ("merkle_root", "string"), ("coinbase_txid", "string"), ("coinbase_script_sig", "string"),
        ("coinbase_tx", "string"), ("merkle_branches", "string"), ("mining_pool", "string"), ("analysis", "string"),
    ],
    "template_set_heights": [("height", "int32"), ("templates", "int32"), ("filled_at", "timestamp")],
    "template_set_feeds": [
        ("height", "int32"), ("feed", "string"), ("pool_id", "int32"), ("pool", "string"), ("sets", "int32"),
        ("templates", "int32"), ("first_received", "timestamp"), ("last_received", "timestamp"),
    ],
    "template_set_pairs": [
        ("height", "int32"), ("feed_a", "string"), ("pool_a", "int32"), ("feed_b", "string"), ("pool_b", "int32"),
        ("shared", "int32"),
    ],
    "stale_blocks": [
        ("height", "int32"), ("block_hash", "string"), ("prev_hash", "string"), ("stale", "bool"),
        ("block_time", "timestamp"), ("first_seen", "timestamp"), ("header_source", "string"),
        ("chaintip_status", "string"), ("last_status", "string"), ("fork_height", "int32"), ("was_active", "bool"),
        ("reorged_in_at", "timestamp"), ("full_block", "bool"), ("version", "int64"), ("bits", "string"),
        ("nonce", "int64"), ("merkle_root", "string"), ("tx_count", "int32"), ("size", "int32"), ("weight", "int32"),
        ("pool_id", "int32"), ("pool", "string"), ("coinbase_script_sig", "string"), ("coinbase_outputs", "string"),
    ],
    "chain_reorgs": [
        ("id", "int64"), ("detected_at", "timestamp"), ("fork_height", "int32"), ("depth", "int32"),
        ("old_tip_hash", "string"), ("old_tip_height", "int32"), ("new_tip_hash", "string"),
        ("new_tip_height", "int32"),
    ],
    "pools": [
        ("id", "int32"), ("name", "string"), ("slug", "string"), ("link", "string"), ("tags", "list<string>"),
        ("addresses", "list<string>"),
    ],
    "fork_episodes": [
        ("parent", "string"), ("height", "int32"), ("heights", "list<int32>"), ("kind", "string"),
        ("first_received", "timestamp"), ("last_received", "timestamp"), ("duration_ms", "int64"),
        ("templates", "int64"), ("pools", "int32"), ("auxpow_templates", "int64"), ("auxpow_share", "float64"),
        ("tip_at_first", "int32"), ("tip_at_last", "int32"), ("tip_offset", "int32"), ("nbits", "list<string>"),
        ("bitcoin_bits", "string"), ("bitcoin_difficulty", "bool"), ("pow_ok", "bool"), ("pow_bits", "string"),
        ("in_stale_blocks", "bool"), ("stale_block_height", "int32"), ("stale_block_miner", "string"),
        ("stale_block_header_source", "string"), ("invalid_coinbase", "string"), ("providers", "int32"),
        ("provider_groups", "list<list<string>>"),
    ],
    "fork_episode_pools": [
        ("parent", "string"), ("height", "int32"), ("pool", "string"), ("connections", "list<string>"),
        ("templates", "int64"),
    ],
    "provider_epochs": [
        ("epoch", "int32"), ("first_height", "int32"), ("last_height", "int32"), ("heights_counted", "int32"),
        ("blocks", "int32"), ("complete", "bool"), ("share_min", "float64"), ("sets_min", "int32"),
        ("miner_built_blocks", "int32"), ("not_on_our_feeds_blocks", "int32"), ("unidentified_blocks", "int32"),
    ],
    "provider_nodes": [
        ("epoch", "int32"), ("node", "int32"), ("feed", "string"), ("pool", "string"), ("sets", "int64"),
        ("templates", "int64"), ("provider", "int32"),
    ],
    "providers": [
        ("epoch", "int32"), ("provider", "int32"), ("feeds", "list<string>"), ("payers", "list<string>"),
        ("nodes", "list<int32>"), ("blocks", "int32"), ("block_pools", "string"),
    ],
}
SCHEMA_VERSION: Dict[str, int] = {t: 1 for t in COLUMNS}

# Stored JSON published as text, with job ids dropped at any depth (strip_job_ids).
JSON_COLUMNS: Dict[str, Tuple[str, ...]] = {"blocks": ("mining_pool", "analysis"), "stale_blocks": ("coinbase_outputs",)}

# Partitioned by epoch: from the database (DB_EPOCH) or the API (API_EPOCH). One file per table: WHOLE.
DB_EPOCH = ("blocks", "template_set_heights", "template_set_feeds", "template_set_pairs")
API_EPOCH = ("provider_epochs", "provider_nodes", "providers")
DB_WHOLE = ("stale_blocks", "chain_reorgs", "pools")
API_WHOLE = ("fork_episodes", "fork_episode_pools")

# Height-range reads (%(lo)s .. %(hi)s), each in a fixed order so a row hash is stable. Byte strings as hex: block,
# parent and transaction hashes and the merkle root in display (explorer) order, as stored; coinbase_txid turned into
# it; merkle_branches and the coinbase as stored (internal byte order, Stratum order of the branches), as the
# templates' are.
EPOCH_SQL: Dict[str, str] = {
    "blocks": """
        SELECT b.height, encode(b.block_hash, 'hex'),
               NOT EXISTS (SELECT 1 FROM stale_blocks s WHERE s.block_hash = b.block_hash AND s.reorged_in_at IS NULL),
               b.block_time, b.seen_at, b.seen_via, b.pool_id, b.mining_pool->>'name',
               coalesce(b.mining_pool->>'identification_method', b.analysis->'pool_identification'->>'method'),
               ARRAY(SELECT f->>'key' FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(b.analysis->'flags') = 'array' THEN b.analysis->'flags' ELSE '[]' END) f),
               b.tx_count, b.size, b.weight, b.version, lpad(to_hex(b.bits), 8, '0'), b.nonce, b.difficulty,
               encode(b.merkle_root, 'hex'), hash_display(b.coinbase_txid), encode(b.coinbase_script_sig, 'hex'),
               encode(b.coinbase_tx, 'hex'), encode(b.merkle_branches, 'hex'), b.mining_pool, b.analysis
          FROM blocks b
         WHERE b.height BETWEEN %(lo)s AND %(hi)s
         ORDER BY b.height, b.block_hash""",
    "template_set_heights": """
        SELECT height, templates, filled_at FROM template_set_heights
         WHERE height BETWEEN %(lo)s AND %(hi)s ORDER BY height""",
    "template_set_feeds": """
        SELECT f.height, f.feed, f.pool_id, p.name, f.sets, f.templates, f.first_received, f.last_received
          FROM template_set_feeds f LEFT JOIN pools p ON p.id = f.pool_id
         WHERE f.height BETWEEN %(lo)s AND %(hi)s
         ORDER BY f.height, f.feed COLLATE "C", f.pool_id NULLS FIRST""",
    "template_set_pairs": """
        SELECT height, feed_a, pool_a, feed_b, pool_b, shared FROM template_set_pairs
         WHERE height BETWEEN %(lo)s AND %(hi)s
         ORDER BY height, feed_a COLLATE "C", pool_a NULLS FIRST, feed_b COLLATE "C", pool_b NULLS FIRST""",
}

WHOLE_SQL: Dict[str, str] = {
    "stale_blocks": """
        SELECT height, encode(block_hash, 'hex'), encode(prev_hash, 'hex'), reorged_in_at IS NULL, block_time,
               first_seen, header_source, chaintip_status, last_status, fork_height, was_active, reorged_in_at,
               full_block, version, lpad(to_hex(bits), 8, '0'), nonce, encode(merkle_root, 'hex'), tx_count, size,
               weight, pool_id, mining_pool->>'name', encode(coinbase_script_sig, 'hex'), coinbase_outputs
          FROM stale_blocks WHERE height <= %(hi)s ORDER BY height, block_hash""",
    "chain_reorgs": """
        SELECT id, detected_at, fork_height, depth, encode(old_tip_hash, 'hex'), old_tip_height,
               encode(new_tip_hash, 'hex'), new_tip_height
          FROM chain_reorgs WHERE new_tip_height <= %(hi)s ORDER BY id""",
    "pools": "SELECT id, name, slug, link, tags, addresses FROM pools ORDER BY id",
}


JOB_ID_KEYS = frozenset({"job_id", "sample_job_id"})


def strip_job_ids(value: Any) -> Any:
    """Job ids are assigned by the pool per connection, so a raw one can identify our collector's session: dropped at
    any depth, as the web does (web/lib/connectionMask.ts stripJobIds)."""
    if isinstance(value, dict):
        return {k: strip_job_ids(v) for k, v in value.items() if k not in JOB_ID_KEYS}
    if isinstance(value, list):
        return [strip_job_ids(v) for v in value]
    return value


def json_text(value: Any) -> Optional[str]:
    """A stored JSON value (psycopg returns jsonb parsed) as compact text, job ids dropped; None stays None."""
    if value is None:
        return None
    if isinstance(value, str):
        value = json.loads(value)
    return json.dumps(strip_job_ids(value), separators=(",", ":"), sort_keys=True, ensure_ascii=False)


def epoch_of(height: int) -> int:
    return height // EPOCH_BLOCKS


def epoch_heights(epoch: int) -> Tuple[int, int]:
    return epoch * EPOCH_BLOCKS, epoch * EPOCH_BLOCKS + EPOCH_BLOCKS - 1


def epoch_path(table: str, epoch: int) -> str:
    return f"{table}/epoch-{epoch}.parquet"


def whole_path(table: str) -> str:
    return f"{table}.parquet"


# --- rows ------------------------------------------------------------------------------------------------------------
def _canonical(v: Any) -> Any:
    if isinstance(v, dt.datetime):
        return v.astimezone(dt.timezone.utc).isoformat()
    if isinstance(v, (list, tuple)):
        return [_canonical(x) for x in v]
    return v


def rows_hash(table: str, rows: Sequence[Sequence[Any]]) -> str:
    """A hash of a table's rows in their (fixed) order, with its schema version: equal rows = equal hash, whatever
    Parquet writer wrote the file."""
    h = hashlib.sha256(f"{table}:{SCHEMA_VERSION[table]}\n".encode())
    for r in rows:
        h.update(json.dumps(_canonical(list(r)), separators=(",", ":"), ensure_ascii=False).encode())
        h.update(b"\n")
    return h.hexdigest()


def _arrow_type(pa: Any, name: str) -> Any:
    if name.startswith("list<") and name.endswith(">"):
        return pa.list_(_arrow_type(pa, name[5:-1]))
    if name == "timestamp":
        return pa.timestamp("us", tz="UTC")
    return {"int32": pa.int32(), "int64": pa.int64(), "float64": pa.float64(), "bool": pa.bool_(),
            "string": pa.string()}[name]


def arrow_schema(table: str) -> Any:
    import pyarrow as pa  # lazily: the backend service never loads it
    return pa.schema([(n, _arrow_type(pa, t)) for n, t in COLUMNS[table]])


def write_parquet(path: pathlib.Path, table: str, rows: Sequence[Sequence[Any]]) -> None:
    """Write rows (tuples in COLUMNS order) to path through a temporary file and a rename. zstd, one row group per
    128k rows, column statistics on (DuckDB skips row groups by height)."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    schema = arrow_schema(table)
    cols = list(zip(*rows)) if rows else [[] for _ in schema]
    data = pa.Table.from_arrays([pa.array(list(c), type=f.type) for c, f in zip(cols, schema)], schema=schema)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    pq.write_table(data, tmp, compression="zstd", row_group_size=128 * 1024)
    os.replace(tmp, path)


def file_sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


# --- API-derived rows ------------------------------------------------------------------------------------------------
def _ms(v: Optional[int]) -> Optional[dt.datetime]:
    return None if v is None else dt.datetime.fromtimestamp(v / 1000, tz=dt.timezone.utc)


def fork_rows(forks: Dict[str, Any]) -> Dict[str, List[Tuple[Any, ...]]]:
    """/api/forks?range=all as rows of fork_episodes and fork_episode_pools, ordered by (height, parent[, pool])."""
    episodes, pools = [], []
    for e in sorted(forks.get("episodes") or [], key=lambda e: (e["height"], e["parent"])):
        f = e.get("facts") or {}
        sb = f.get("stale_block") or {}
        ic = e.get("invalid_coinbase")
        episodes.append((
            e["parent"], e["height"], e.get("heights"), e["kind"], _ms(e.get("first_ms")), _ms(e.get("last_ms")),
            e.get("duration_ms"), e.get("templates"), len(e.get("pools") or []), e.get("auxpow_templates"),
            None if e.get("auxpow_share") is None else float(e["auxpow_share"]), f.get("tip_at_first"), f.get("tip_at_last"), f.get("tip_offset"), f.get("nbits"),
            f.get("bitcoin_bits"), f.get("bitcoin_difficulty"), f.get("pow_ok"), f.get("pow_bits"),
            f.get("in_stale_blocks"), sb.get("height"), sb.get("miner"), sb.get("header_source"),
            None if ic is None else json.dumps(ic, separators=(",", ":"), sort_keys=True),
            e.get("providers"), e.get("provider_groups"),
        ))
        for p in sorted(e.get("pools") or [], key=lambda p: p["pool"]):
            pools.append((e["parent"], e["height"], p["pool"], p.get("connections"), p.get("templates")))
    return {"fork_episodes": episodes, "fork_episode_pools": pools}


def evidence_rows(ev: Dict[str, Any]) -> Dict[str, List[Tuple[Any, ...]]]:
    """/api/template-providers/evidence?epoch=N as rows of provider_epochs, provider_nodes and providers."""
    epoch = ev["epoch"]
    other = ev.get("other_blocks") or {}
    head = [(epoch, ev.get("first_height"), ev.get("last_height"), ev.get("heights_counted"), ev.get("blocks"),
             ev.get("complete"), ev.get("share_min"), ev.get("sets_min"), other.get("miner_built"),
             other.get("not_on_our_feeds"), other.get("unidentified"))]
    nodes = [(epoch, i, n["feed"], n.get("pool"), n.get("sets"), n.get("templates"), n.get("provider"))
             for i, n in enumerate(ev.get("nodes") or [])]
    provs = [(epoch, i, p.get("feeds"), p.get("payers"), p.get("nodes"), p.get("blocks"),
              json.dumps(p.get("block_pools") or [], separators=(",", ":")))
             for i, p in enumerate(ev.get("providers") or [])]
    return {"provider_epochs": head, "provider_nodes": nodes, "providers": provs}


class Api:
    """The site's JSON API (read-only), one request at a time with a pause between them."""

    def __init__(self, base: str, session: Any = None):
        import requests
        self.base = base.rstrip("/")
        self.s = session or requests.Session()
        self.s.headers.setdefault("User-Agent", "stratum-work-dataset-export/1")
        self._last = 0.0

    def get(self, path: str) -> Optional[Dict[str, Any]]:
        wait = self._last + API_PAUSE_S - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        r = self.s.get(self.base + path, timeout=API_TIMEOUT_S)
        self._last = time.monotonic()
        if r.status_code == 404:
            return None
        r.raise_for_status()
        return r.json()


# --- the run ---------------------------------------------------------------------------------------------------------
class Index:
    """index.json: per table its schema version, columns and files (path, epoch, heights, rows, bytes, sha256 of
    the file, rows_sha256, complete, written_at, checked_at)."""

    def __init__(self, out: pathlib.Path):
        self.out = out
        p = out / "index.json"
        self.data: Dict[str, Any] = json.loads(p.read_text()) if p.exists() else {}
        self.tables: Dict[str, Any] = self.data.get("tables") or {}

    def entry(self, table: str, path: str) -> Optional[Dict[str, Any]]:
        for f in (self.tables.get(table) or {}).get("files", []):
            if f["path"] == path:
                return f
        return None

    def put(self, table: str, entry: Dict[str, Any]) -> None:
        t = self.tables.setdefault(table, {})
        t["schema_version"] = SCHEMA_VERSION[table]
        t["partitioned_by"] = "epoch" if table in DB_EPOCH + API_EPOCH else None
        t["columns"] = [{"name": n, "type": ty} for n, ty in COLUMNS[table]]
        files = [f for f in t.get("files", []) if f["path"] != entry["path"]]
        files.append(entry)
        t["files"] = sorted(files, key=lambda f: (f.get("epoch") or -1, f["path"]))

    def checked(self, epoch: int) -> Optional[str]:
        """When the epoch's partitions were last checked (the oldest of its tables), None if any is missing."""
        times = []
        for table in DB_EPOCH:
            e = self.entry(table, epoch_path(table, epoch))
            if e is None:
                return None
            times.append(e["checked_at"])
        return min(times)

    def save(self, meta: Dict[str, Any]) -> None:
        self.data = {"index_version": INDEX_VERSION, **meta, "epoch_blocks": EPOCH_BLOCKS,
                     "tables": {t: self.tables[t] for t in sorted(self.tables)}}
        tmp = self.out / "index.json.tmp"
        tmp.write_text(json.dumps(self.data, indent=1) + "\n")
        os.replace(tmp, self.out / "index.json")


class Exporter:
    def __init__(self, out: pathlib.Path, connect: Callable[[], Any], api: Optional[Api] = None,
                 settle: int = DEFAULT_SETTLE, recent_heights: int = DEFAULT_RECENT_HEIGHTS,
                 max_epochs: int = DEFAULT_MAX_EPOCHS, epochs: Optional[Sequence[int]] = None,
                 now: Callable[[], dt.datetime] = None):
        self.out, self.connect, self.api = out, connect, api
        self.settle, self.recent_heights, self.max_epochs = settle, recent_heights, max_epochs
        self.epochs = None if epochs is None else sorted(set(epochs))
        self.now = now or (lambda: dt.datetime.now(dt.timezone.utc))
        self.index = Index(out)
        self.stats = {"written": [], "unchanged": 0, "epochs": []}
        self._run_at: Optional[str] = None

    def _stamp(self) -> str:
        """The run's time (one per run: every file it checks or writes carries the same)."""
        if self._run_at is None:
            self._run_at = self.now().replace(microsecond=0).isoformat().replace("+00:00", "Z")
        return self._run_at

    def _store(self, table: str, path: str, rows: Sequence[Sequence[Any]], extra: Dict[str, Any]) -> None:
        digest = rows_hash(table, rows)
        old = self.index.entry(table, path)
        now = self._stamp()
        target = self.out / path
        if old and old.get("rows_sha256") == digest and target.exists():
            old.update(extra, checked_at=now)
            self.index.put(table, old)
            self.stats["unchanged"] += 1
            return
        write_parquet(target, table, rows)
        self.index.put(table, {"path": path, **extra, "rows": len(rows), "bytes": target.stat().st_size,
                               "sha256": file_sha256(target), "rows_sha256": digest, "written_at": now,
                               "checked_at": now})
        self.stats["written"].append(path)

    def bounds(self, cur: Any) -> Tuple[Optional[int], Optional[int], Optional[int]]:
        """(lowest stored block height, our tip, the highest height exported = tip - settle)."""
        cur.execute("SELECT min(height), max(height) FROM blocks WHERE NOT EXISTS (SELECT 1 FROM stale_blocks s "
                    "WHERE s.block_hash = blocks.block_hash AND s.reorged_in_at IS NULL)")
        lo, tip = cur.fetchone()
        return lo, tip, (None if tip is None else tip - self.settle)

    def plan(self, lo: int, hi: int) -> List[int]:
        """The epochs this run reads: the recent ones, then up to max_epochs others (never written first, then the
        longest since checked)."""
        first, last = epoch_of(lo), epoch_of(hi)
        if self.epochs is not None:
            return [e for e in self.epochs if first <= e <= last]
        recent = list(range(max(first, epoch_of(max(lo, hi - self.recent_heights + 1))), last + 1))
        others = [e for e in range(first, last + 1) if e not in recent]
        others.sort(key=lambda e: (self.index.checked(e) is not None, self.index.checked(e) or "", -e))
        return recent + others[:max(0, self.max_epochs)]

    @staticmethod
    def _rows(table: str, rows: Sequence[Sequence[Any]]) -> List[Tuple[Any, ...]]:
        """The JSON columns as text with job ids dropped (JSON_COLUMNS); other columns as read."""
        idx = [i for i, (n, _) in enumerate(COLUMNS[table]) if n in JSON_COLUMNS.get(table, ())]
        if not idx:
            return [tuple(r) for r in rows]
        out = []
        for r in rows:
            r = list(r)
            for i in idx:
                r[i] = json_text(r[i])
            out.append(tuple(r))
        return out

    def export_epoch(self, epoch: int, lo: int, hi: int) -> None:
        e_lo, e_hi = epoch_heights(epoch)
        q_lo, q_hi = max(e_lo, lo), min(e_hi, hi)
        extra = {"epoch": epoch, "first_height": q_lo, "last_height": q_hi, "complete": q_hi == e_hi}
        with self.connect() as conn:
            conn.read_only = True
            conn.isolation_level = REPEATABLE_READ  # one snapshot for the epoch's tables
            with conn.transaction(), conn.cursor() as cur:
                for table in DB_EPOCH:
                    cur.execute(EPOCH_SQL[table], {"lo": q_lo, "hi": q_hi})
                    self._store(table, epoch_path(table, epoch), self._rows(table, cur.fetchall()), extra)
        if self.api is not None:
            ev = self.api.get(f"/api/template-providers/evidence?epoch={epoch}")
            if ev is not None:  # 404: no counted heights in the epoch
                ex = {"epoch": epoch, "first_height": e_lo, "last_height": e_hi, "complete": bool(ev.get("complete"))}
                for table, rows in evidence_rows(ev).items():
                    self._store(table, epoch_path(table, epoch), rows, ex)
        self.stats["epochs"].append(epoch)

    def run(self) -> Dict[str, Any]:
        self.out.mkdir(parents=True, exist_ok=True)
        with self.connect() as conn:
            conn.read_only = True
            with conn.cursor() as cur:
                lo, tip, hi = self.bounds(cur)
                if tip is None or hi < lo:
                    return {"note": "no blocks to export", "tip_height": tip}
                with conn.transaction():
                    for table in DB_WHOLE:
                        sql = WHOLE_SQL[table]
                        cur.execute(sql, {"hi": hi} if "%(hi)s" in sql else None)
                        self._store(table, whole_path(table), self._rows(table, cur.fetchall()), {})
        for epoch in self.plan(lo, hi):
            self.export_epoch(epoch, lo, hi)
        if self.api is not None:
            forks = self.api.get("/api/forks?range=all")
            if forks is not None:
                for table, rows in fork_rows(forks).items():
                    self._store(table, whole_path(table), rows, {"tip_height": forks.get("tip_height")})
        self.index.save({"generated_at": self._stamp(), "tip_height": tip, "exported_to_height": hi,
                         "first_height": lo})
        return {"tip_height": tip, "exported_to_height": hi, "epochs": self.stats["epochs"],
                "written": len(self.stats["written"]), "unchanged": self.stats["unchanged"]}


def _connect_from_env() -> Callable[[], Any]:
    import psycopg
    kw = dict(host=os.getenv("PG_HOST", "postgres"), port=int(os.getenv("PG_PORT", "5432")),
              dbname=os.getenv("PG_DATABASE", "stratum"), user=os.getenv("PG_USER", "export"),
              sslmode=os.getenv("PG_SSLMODE", "prefer"), connect_timeout=10,
              application_name="stratum-work-dataset-export",
              options="-c statement_timeout=300s -c default_transaction_read_only=on")
    if os.getenv("PG_PASSWORD"):
        kw["password"] = os.environ["PG_PASSWORD"]
    if os.getenv("PG_SSLROOTCERT"):
        kw["sslrootcert"] = os.environ["PG_SSLROOTCERT"]
    return lambda: psycopg.connect(**kw)


def main(argv: Optional[List[str]] = None, connect: Callable[[], Any] = None, api: Optional[Api] = None) -> int:
    p = argparse.ArgumentParser(prog="python -m dataset_export", description=__doc__.split("\n\n")[0])
    p.add_argument("--out", default=os.getenv("DATASET_EXPORT_OUT"), help="output directory (DATASET_EXPORT_OUT)")
    p.add_argument("--api-url", default=os.getenv("DATASET_API_URL"),
                   help="the site's base URL for the API-derived tables (DATASET_API_URL; unset: skip them)")
    p.add_argument("--settle", type=int, default=DEFAULT_SETTLE,
                   help=f"export heights up to our tip minus this (default {DEFAULT_SETTLE})")
    p.add_argument("--recent-heights", type=int, default=DEFAULT_RECENT_HEIGHTS,
                   help=f"re-read every epoch holding the last N exported heights (default {DEFAULT_RECENT_HEIGHTS})")
    p.add_argument("--max-epochs", type=int, default=DEFAULT_MAX_EPOCHS,
                   help=f"other epochs per run: missing first, then the longest since checked (default "
                        f"{DEFAULT_MAX_EPOCHS})")
    p.add_argument("--epochs", help="read exactly these epochs instead (N or N-M), e.g. to re-check a range")
    args = p.parse_args(argv)
    epochs = None
    if args.epochs:
        a, _, b = args.epochs.partition("-")
        epochs = list(range(int(a), int(b or a) + 1))
    if not args.out or args.settle < 0 or args.recent_heights < 1 or args.max_epochs < 0:
        p.print_help(sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s", stream=sys.stderr)
    if api is None and args.api_url:
        api = Api(args.api_url)
    ex = Exporter(pathlib.Path(args.out), connect or _connect_from_env(), api=api, settle=args.settle,
                  recent_heights=args.recent_heights, max_epochs=args.max_epochs, epochs=epochs)
    print(json.dumps(ex.run(), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
