"""Public datasets (dataset_export.py): which epochs a run reads, the row hash, the API-derived rows, Parquet files
with the declared schema, index.json, rewrites only on changed rows, and against a real migrated database: every
table's rows for a seeded epoch, read back from the files.
"""
import datetime as dt
import json
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import dataset_export as de  # noqa: E402

T = dt.datetime(2026, 12, 1, 12, 0, tzinfo=dt.timezone.utc)

FORKS = {
    "tip_height": 979175,
    "episodes": [
        {"parent": "bb" * 32, "height": 971190, "heights": [971190],
         "pools": [{"pool": "ViaBTC", "connections": ["a"], "templates": 3}],
         "first_ms": 1791864651519, "last_ms": 1791864666186, "duration_ms": 14667, "templates": 3,
         "auxpow_templates": 3, "auxpow_share": 1,
         "facts": {"tip_at_first": 971188, "tip_at_last": 971188, "tip_offset": 1, "nbits": ["17021ef0"],
                   "bitcoin_bits": "17021ef0", "bitcoin_bits_at": "17021ef0", "bitcoin_difficulty": True,
                   "pow_ok": False, "pow_bits": "17021ef0", "in_stale_blocks": False, "stale_block": None},
         "kind": "invalid_parent", "invalid_coinbase": None, "providers": 1, "provider_groups": [["ViaBTC"]]},
        {"parent": "aa" * 32, "height": 847850, "heights": [847850],
         "pools": [{"pool": "F2Pool", "connections": ["a"], "templates": 18},
                   {"pool": "AntPool", "connections": ["a", "b"], "templates": 22}],
         "first_ms": 1718337481811, "last_ms": 1718338090814, "duration_ms": 609003, "templates": 40,
         "auxpow_templates": None, "auxpow_share": None,
         "facts": {"tip_at_first": 847849, "tip_at_last": 847850, "tip_offset": 0, "nbits": ["17035cb8"],
                   "bitcoin_bits": "17035cb8", "bitcoin_difficulty": True, "pow_ok": True, "pow_bits": "17035cb8",
                   "in_stale_blocks": True,
                   "stale_block": {"height": 847849, "header_source": "bitcoin-data/stale-blocks",
                                   "miner": "Foundry USA", "prev": "00" * 32}},
         "kind": "stale", "invalid_coinbase": {"pools": ["X"]}, "providers": None, "provider_groups": []},
    ],
}

EVIDENCE = {
    "epoch": 484, "first_height": 975744, "last_height": 977759, "heights_counted": 2016, "blocks": 2016,
    "complete": True, "share_min": 0.8, "sets_min": 5,
    "nodes": [{"feed": "Parasite", "pool": "Parasite", "sets": 160920, "templates": 261918, "provider": 1},
              {"feed": "TrustPool", "pool": None, "sets": 93259, "templates": 254699, "provider": 0}],
    "providers": [{"feeds": ["TrustPool"], "payers": [], "nodes": [1], "blocks": 508,
                   "block_pools": [{"pool": "ViaBTC", "blocks": 508}]},
                  {"feeds": ["Parasite"], "payers": ["Parasite"], "nodes": [0], "blocks": 3, "block_pools": []}],
    "other_blocks": {"miner_built": 56, "not_on_our_feeds": 11, "unidentified": 8},
    "pairs": [[0, 1, 23, 1]],
}


def read(path):
    import pyarrow.parquet as pq
    return pq.read_table(path)


class PureTests(unittest.TestCase):
    def test_epochs(self):
        self.assertEqual(de.epoch_of(975744), 484)
        self.assertEqual(de.epoch_heights(484), (975744, 977759))
        self.assertEqual(de.epoch_path("blocks", 484), "blocks/epoch-484.parquet")

    def test_rows_hash_depends_on_rows_order_and_schema_version(self):
        a = [(1, "x", T), (2, None, None)]
        self.assertEqual(de.rows_hash("pools", a), de.rows_hash("pools", list(a)))
        self.assertNotEqual(de.rows_hash("pools", a), de.rows_hash("pools", a[::-1]))
        self.assertNotEqual(de.rows_hash("pools", a), de.rows_hash("pools", [(1, "x", T), (2, None, T)]))
        # the same instant in another time zone is the same row
        other = T.astimezone(dt.timezone(dt.timedelta(hours=-8)))
        self.assertEqual(de.rows_hash("pools", [(1, "x", T)]), de.rows_hash("pools", [(1, "x", other)]))
        old = de.SCHEMA_VERSION["pools"]
        try:
            de.SCHEMA_VERSION["pools"] = old + 1
            self.assertNotEqual(de.rows_hash("pools", a), de.rows_hash("blocks", a))
            bumped = de.rows_hash("pools", a)
        finally:
            de.SCHEMA_VERSION["pools"] = old
        self.assertNotEqual(bumped, de.rows_hash("pools", a))

    def test_job_ids_dropped_at_any_depth(self):
        stored = {"coinbase_parse": {"unparsed": [{"pool_name": "P", "templates": 1, "sample_job_id": "69e4#0"}],
                                     "repaired": []}, "flags": [{"key": "k", "details": {"job_id": "x", "n": 1}}]}
        text = de.json_text(stored)
        self.assertNotIn("job_id", text)
        self.assertEqual(json.loads(text), {"coinbase_parse": {"unparsed": [{"pool_name": "P", "templates": 1}],
                                                               "repaired": []},
                                            "flags": [{"key": "k", "details": {"n": 1}}]})
        self.assertEqual(de.json_text(json.dumps(stored)), text)          # text in, the same
        self.assertIsNone(de.json_text(None))

    def test_fork_rows(self):
        rows = de.fork_rows(FORKS)
        eps, pools = rows["fork_episodes"], rows["fork_episode_pools"]
        self.assertEqual([e[1] for e in eps], [847850, 971190])          # by height
        cols = [n for n, _ in de.COLUMNS["fork_episodes"]]
        self.assertTrue(all(len(e) == len(cols) for e in eps))
        stale = dict(zip(cols, eps[0]))
        self.assertEqual(stale["kind"], "stale")
        self.assertEqual(stale["pools"], 2)
        self.assertEqual(stale["stale_block_height"], 847849)
        self.assertEqual(stale["stale_block_header_source"], "bitcoin-data/stale-blocks")
        self.assertEqual(json.loads(stale["invalid_coinbase"]), {"pools": ["X"]})
        self.assertEqual(stale["first_received"], dt.datetime(2024, 6, 14, 3, 58, 1, 811000, tzinfo=dt.timezone.utc))
        inv = dict(zip(cols, eps[1]))
        self.assertEqual((inv["auxpow_share"], inv["pow_ok"], inv["stale_block_height"]), (1.0, False, None))
        self.assertEqual([(p[2], p[3]) for p in pools], [("AntPool", ["a", "b"]), ("F2Pool", ["a"]), ("ViaBTC", ["a"])])

    def test_evidence_rows(self):
        rows = de.evidence_rows(EVIDENCE)
        self.assertEqual(rows["provider_epochs"], [(484, 975744, 977759, 2016, 2016, True, 0.8, 5, 56, 11, 8)])
        self.assertEqual(rows["provider_nodes"][1], (484, 1, "TrustPool", None, 93259, 254699, 0))
        p0 = rows["providers"][0]
        self.assertEqual(p0[:6], (484, 0, ["TrustPool"], [], [1], 508))
        self.assertEqual(json.loads(p0[6]), [{"pool": "ViaBTC", "blocks": 508}])

    def test_every_table_writes_its_declared_schema(self):
        rows = {**de.fork_rows(FORKS), **de.evidence_rows(EVIDENCE)}
        with tempfile.TemporaryDirectory() as d:
            for table in de.COLUMNS:
                path = pathlib.Path(d) / f"{table}.parquet"
                de.write_parquet(path, table, rows.get(table, []))
                t = read(path)
                self.assertEqual(t.schema, de.arrow_schema(table), table)
                self.assertEqual(t.num_rows, len(rows.get(table, [])), table)
                self.assertFalse(path.with_name(path.name + ".tmp").exists())
            import pyarrow.parquet as pq
            self.assertEqual(pq.ParquetFile(pathlib.Path(d) / "fork_episodes.parquet").metadata.row_group(0)
                             .column(0).compression, "ZSTD")

    def test_plan(self):
        with tempfile.TemporaryDirectory() as d:
            ex = de.Exporter(pathlib.Path(d), connect=None, recent_heights=288, max_epochs=2)
            lo, hi = 846755, 979169                      # epochs 420 .. 485
            # nothing written yet: the recent epoch, then the newest missing ones
            self.assertEqual(ex.plan(lo, hi), [485, 484, 483])
            # 288 heights into an epoch: the one before too
            self.assertEqual(ex.plan(lo, de.epoch_heights(485)[0] + 100)[:2], [484, 485])
            # written ones are checked oldest first, after the missing ones
            for e, at in ((420, "2026-12-01T00:00:00Z"), (421, "2026-11-30T00:00:00Z")):
                for table in de.DB_EPOCH:
                    ex.index.put(table, {"path": de.epoch_path(table, e), "epoch": e, "checked_at": at})
            ex.max_epochs = 66
            order = ex.plan(lo, hi)
            self.assertEqual(order[-2:], [421, 420])
            self.assertEqual(len(order), 66)
            ex.epochs = [400, 430, 431, 999]
            self.assertEqual(ex.plan(lo, hi), [430, 431])   # explicit epochs, within the stored range


class FakeCursor:
    """Answers the exporter's reads from canned rows per table, recording the parameters."""

    def __init__(self, db):
        self.db, self.result = db, []

    def execute(self, sql, params=None):
        self.db.calls.append((sql, params))
        if "SELECT min(height), max(height) FROM blocks" in sql:
            self.result = [self.db.bounds]
            return
        for table, rows in self.db.rows.items():
            if f"FROM {table}" in sql.split("WHERE")[0] or f"FROM {table} " in sql:
                lo, hi = (params or {}).get("lo"), (params or {}).get("hi")
                self.result = [r for r in rows if lo is None or lo <= r[0] <= hi]
                return
        raise AssertionError(sql)

    def fetchone(self):
        return self.result[0]

    def fetchall(self):
        return list(self.result)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeConn:
    def __init__(self, db):
        self.db = db

    def cursor(self):
        return FakeCursor(self.db)

    def transaction(self):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeDb:
    def __init__(self):
        self.calls = []
        self.bounds = (975744, 977765)            # epoch 484 .. 485; exported to 977759 (the end of 484)
        blk = lambda h: (h, f"{h:064x}", True, T, None, None, 1, "P", "tag", [], 1, 1, 4, 2, "1701f0a3", 7, 1.0,
                         "00" * 32, "11" * 32, "03", "01", "", "{}", "{}")
        self.rows = {
            "blocks": [blk(h) for h in range(975744, 977766)],
            "template_set_heights": [(h, 3, T) for h in range(975744, 977760)],
            "template_set_feeds": [(975744, "F", None, None, 1, 2, T, T)],
            "template_set_pairs": [],
            "stale_blocks": [], "chain_reorgs": [], "pools": [(1, "P", "p", None, ["t"], [])],
        }

    def connect(self):
        return FakeConn(self)


class FakeApi:
    def __init__(self):
        self.paths = []

    def get(self, path):
        self.paths.append(path)
        if path.startswith("/api/forks"):
            return FORKS
        epoch = int(path.rsplit("=", 1)[1])
        return dict(EVIDENCE, epoch=epoch) if epoch == 484 else None


class RunTests(unittest.TestCase):
    def test_run_writes_files_and_index_then_rewrites_only_changes(self):
        db, api = FakeDb(), FakeApi()
        with tempfile.TemporaryDirectory() as d:
            out = pathlib.Path(d)
            clock = iter(T + dt.timedelta(hours=i) for i in range(3))     # one reading per run
            ex = lambda: de.Exporter(out, db.connect, api=api, now=lambda: next(clock))
            r = ex().run()
            self.assertEqual((r["tip_height"], r["exported_to_height"], r["epochs"]), (977765, 977759, [484]))
            idx = json.loads((out / "index.json").read_text())
            self.assertEqual(idx["index_version"], 1)
            self.assertEqual(idx["exported_to_height"], 977759)
            blocks = idx["tables"]["blocks"]
            self.assertEqual(blocks["partitioned_by"], "epoch")
            self.assertEqual([c["name"] for c in blocks["columns"]][:3], ["height", "block_hash", "active"])
            f = blocks["files"][0]
            self.assertEqual((f["path"], f["epoch"], f["first_height"], f["last_height"], f["rows"], f["complete"]),
                             ("blocks/epoch-484.parquet", 484, 975744, 977759, 2016, True))
            self.assertEqual(f["sha256"], de.file_sha256(out / f["path"]))
            self.assertEqual(read(out / f["path"]).num_rows, 2016)       # heights above tip - settle left out
            self.assertEqual(read(out / "fork_episodes.parquet").num_rows, 2)
            self.assertEqual(read(out / "provider_nodes/epoch-484.parquet").num_rows, 2)
            self.assertIn("/api/forks?range=all", api.paths)
            self.assertNotIn("providers", [k for k in idx["tables"] if not idx["tables"][k]["files"]])
            # the DB reads were read-only, bounded by height
            self.assertTrue(any(p == {"lo": 975744, "hi": 977759} for _, p in db.calls))

            first = {t: [dict(x) for x in v["files"]] for t, v in idx["tables"].items()}
            r2 = ex().run()
            self.assertEqual(r2["written"], 0)
            idx2 = json.loads((out / "index.json").read_text())
            for t, files in first.items():
                for a, b in zip(files, idx2["tables"][t]["files"]):
                    self.assertEqual(a["written_at"], b["written_at"])
                    self.assertEqual(a["sha256"], b["sha256"])
                    self.assertLess(a["checked_at"], b["checked_at"])

            # a finding added to one old block: only blocks/epoch-484 is written again
            row = list(db.rows["blocks"][5])
            row[9] = ["prev_hash_fork"]
            db.rows["blocks"][5] = tuple(row)
            r3 = ex().run()
            idx3 = json.loads((out / "index.json").read_text())
            self.assertEqual(r3["written"], 1)
            self.assertNotEqual(idx3["tables"]["blocks"]["files"][0]["sha256"], f["sha256"])
            self.assertEqual(read(out / f["path"]).column("findings").to_pylist()[5], ["prev_hash_fork"])

    def test_cli_needs_an_output(self):
        with self.assertRaises(SystemExit):
            de.main(["--help"])
        self.assertEqual(de.main([], connect=FakeDb().connect), 2)


@unittest.skipUnless(os.getenv("PG_TEST_HOST"), "set PG_TEST_HOST etc. to run against a migrated Postgres")
class PostgresTests(unittest.TestCase):
    """Against a real, migrated database: rows seeded as the owner in one epoch far above other suites' heights, read
    as a user of the test role (stratum_backend reads every exported table; db/test-migrations.sh checks the
    stratum_export role itself)."""

    def setUp(self):
        import psycopg
        self.psycopg = psycopg
        self.admin = os.environ["PG_TEST_ADMIN_DSN"]
        self.user = dict(host=os.environ["PG_TEST_HOST"], port=int(os.getenv("PG_TEST_PORT", "5432")),
                         dbname=os.getenv("PG_TEST_DATABASE", "stratum"), user=os.environ["PG_TEST_USER"],
                         password=os.environ["PG_TEST_PASSWORD"], sslmode="disable")
        self.E = 9000 + int(dt.datetime.now().timestamp()) % 500     # an epoch at heights ~18M
        lo, _ = de.epoch_heights(self.E)
        self.hs = list(range(lo, lo + 20))
        self.hash = {h: bytes.fromhex(f"{h:064x}") for h in self.hs}
        self.stale = bytes.fromhex("5e" * 32)
        with psycopg.connect(self.admin) as c:
            self._cleanup(c)
            for h in self.hs:
                analysis = {"pool_identification": {"method": "tag"}}
                if h == self.hs[3]:
                    analysis["flags"] = [{"key": "prev_hash_fork", "icon": "fork"}]
                    analysis["coinbase_parse"] = {"repaired": [], "unparsed": [
                        {"pool_name": "P", "templates": 1, "sample_job_id": "69e4322f89c05602#0"}]}
                c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, pool_id,"
                          " mining_pool, analysis, bits, coinbase_txid, merkle_root) VALUES (%s, %s, %s, %s, '\\x0300',"
                          " 1, %s, %s, %s, %s, %s)",
                          (self.hash[h], h, T, T, json.dumps({"name": "P", "identification_method": "tag"}),
                           json.dumps(analysis), 0x1701f0a3, bytes(range(32)), b"\x11" * 32))
            # a second, stale block at one height
            c.execute("INSERT INTO blocks (block_hash, height, block_time, coinbase_script_sig) VALUES (%s, %s, %s, '\\x00')",
                      (self.stale, self.hs[5], T))
            c.execute("INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce,"
                      " merkle_root, chaintip_status, last_status, tip_hash, fork_height) VALUES"
                      " (%s, %s, %s, 1, %s, 1, 1, '\\x00', 'valid-fork', 'valid-fork', %s, %s)",
                      (self.stale, self.hs[5], self.hash[self.hs[4]], T, self.stale, self.hs[4]))
            for h in self.hs[:15]:
                c.execute("INSERT INTO template_set_heights (height, templates) VALUES (%s, 4)", (h,))
                c.execute("INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received,"
                          " last_received) VALUES (%s, 'F1', NULL, 2, 3, %s, %s), (%s, 'F2', 1, 1, 1, %s, %s)",
                          (h, T, T, h, T, T))
                c.execute("INSERT INTO template_set_pairs (height, feed_a, pool_a, feed_b, pool_b, shared)"
                          " VALUES (%s, 'F1', NULL, 'F2', 1, 1)", (h,))
        self.addCleanup(self._cleanup_now)

    def _cleanup(self, c):
        for table in ("template_set_pairs", "template_set_feeds", "template_set_heights"):
            c.execute(f"DELETE FROM {table} WHERE height = ANY(%s)", (self.hs,))
        c.execute("DELETE FROM stale_blocks WHERE block_hash = %s", (self.stale,))
        c.execute("DELETE FROM blocks WHERE height = ANY(%s)", (self.hs,))

    def _cleanup_now(self):
        with self.psycopg.connect(self.admin) as c:
            self._cleanup(c)

    def test_export_one_epoch(self):
        connect = lambda: self.psycopg.connect(**self.user)
        with tempfile.TemporaryDirectory() as d:
            out = pathlib.Path(d)
            r = de.Exporter(out, connect, epochs=[self.E], settle=6).run()
            self.assertEqual(r["epochs"], [self.E])
            b = read(out / de.epoch_path("blocks", self.E)).to_pylist()
            # the tip is ours (the highest active block): heights up to tip - 6, both blocks at the raced height
            self.assertEqual(r["exported_to_height"], self.hs[-1] - 6)
            self.assertEqual(len(b), 20 - 6 + 1)          # 14 heights, one with two blocks
            at5 = [x for x in b if x["height"] == self.hs[5]]
            self.assertEqual(sorted(x["active"] for x in at5), [False, True])
            x = next(x for x in b if x["height"] == self.hs[3])
            self.assertEqual(x["findings"], ["prev_hash_fork"])
            self.assertEqual(json.loads(x["analysis"])["coinbase_parse"]["unparsed"], [{"pool_name": "P", "templates": 1}])
            self.assertEqual(json.loads(x["mining_pool"]), {"name": "P", "identification_method": "tag"})
            self.assertEqual((x["pool"], x["pool_method"], x["bits"]), ("P", "tag", "1701f0a3"))
            self.assertEqual(x["coinbase_txid"], bytes(range(32))[::-1].hex())     # display order
            self.assertEqual(x["block_hash"], f"{self.hs[3]:064x}")
            self.assertEqual(x["block_time"], T)
            self.assertEqual(read(out / de.epoch_path("template_set_heights", self.E)).num_rows, 14)
            self.assertEqual(read(out / de.epoch_path("template_set_feeds", self.E)).num_rows, 28)
            self.assertEqual(read(out / de.epoch_path("template_set_pairs", self.E)).num_rows, 14)
            sb = [x for x in read(out / "stale_blocks.parquet").to_pylist() if x["block_hash"] == "5e" * 32]
            self.assertEqual((sb[0]["stale"], sb[0]["prev_hash"]), (True, f"{self.hs[4]:064x}"))
            idx = json.loads((out / "index.json").read_text())
            self.assertFalse(idx["tables"]["blocks"]["files"][0]["complete"])
            # again: nothing rewritten
            self.assertEqual(de.Exporter(out, connect, epochs=[self.E], settle=6).run()["written"], 0)


if __name__ == "__main__":
    unittest.main()
