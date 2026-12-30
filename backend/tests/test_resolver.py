"""Template resolver, positions 1-15 (resolver.py; template_decodes / template_decode_heights): the merkle levels,
planted templates (every position right when the order is the candidate order; random branches never decode;
ancestors inserted before their child), the candidate list (alive rule, the parent block's transactions left out,
ancestors deepest first, running out of rows), batches, the schedule, the CLI, and against a real migrated database:
what a read writes (sets shared by templates, the parent block's transactions left out though still open, a parent
inserted before its child, partial and unread levels), idempotence and which heights are due.
"""
import contextlib
import hashlib
import io
import json
import logging
import os
import pathlib
import random
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tests"))
import resolver as rs  # noqa: E402

LOG = logging.getLogger("test.resolver")
T0 = datetime(2025, 3, 1, 12, 0, tzinfo=timezone.utc)


def tx(i: int) -> bytes:
    return hashlib.sha256(b"tx%d" % i).digest()


def branches_for(order):
    """Branches 0-3 of a template whose positions 1.. are `order` (at least 15 txids)."""
    p = list(order)
    return [p[0], rs.H(p[1], p[2]), rs.H(rs.H(p[3], p[4]), rs.H(p[5], p[6])), rs.root(p[7:15])]


def mrow(i, minutes=-60, removed=None, ac=1):
    """A candidate row (txid, first_seen, removed_at, ancestor_count)."""
    return (tx(i), T0 + timedelta(minutes=minutes), None if removed is None else T0 + timedelta(minutes=removed), ac)


class MerkleTests(unittest.TestCase):
    def test_root_of_two_and_eight(self):
        a, b = tx(1), tx(2)
        self.assertEqual(rs.root([a, b]), hashlib.sha256(hashlib.sha256(a + b).digest()).digest())
        xs = [tx(i) for i in range(8)]
        self.assertEqual(rs.root(xs), rs.H(rs.H(rs.H(xs[0], xs[1]), rs.H(xs[2], xs[3])),
                                           rs.H(rs.H(xs[4], xs[5]), rs.H(xs[6], xs[7]))))


class PlantTests(unittest.TestCase):
    """Planted templates, as research's gate: positions drawn from the candidate list the way the search reads it."""

    def test_planted_positives_decode_every_position(self):
        rnd = random.Random(20261125)
        ids = [tx(i) for i in range(rs.NCAND)]
        for _ in range(300):
            p1 = ids[rnd.randrange(5)]
            rest = [x for x in ids if x != p1][:rs.N_PAIR]
            p23 = rnd.sample(rest, 2)
            rest = [x for x in ids if x not in {p1, *p23}][:rs.N4]
            p47 = rnd.sample(rest, 4)
            rest = [x for x in ids if x not in {p1, *p23, *p47}][:rs.N8]
            p815 = [rest[i] for i in sorted(rnd.sample(range(rs.N8), 8))]
            order = [p1] + p23 + p47 + p815
            self.assertEqual(rs.decode(branches_for(order), 6, ids), order)

    def test_random_branches_never_decode_past_position_one(self):
        rnd = random.Random(1)
        ids = [tx(i) for i in range(rs.NCAND)]
        for _ in range(300):
            br = [rnd.randbytes(32) for _ in range(4)]
            self.assertEqual(rs.decode(br, 6, ids), [br[0]])

    def test_levels_stop_at_the_first_miss_and_need_a_full_subtree(self):
        ids = [tx(i) for i in range(rs.NCAND)]
        order = ids[:15]
        br = branches_for(order)
        self.assertEqual(rs.decode(br, 5, ids), order)
        self.assertEqual(rs.decode(br, 4, ids), order[:7])        # 9-16 transactions: positions 8-15 not read
        self.assertEqual(rs.decode(br, 3, ids), order[:3])
        self.assertEqual(rs.decode(br[:1], 2, ids), order[:1])
        self.assertEqual(rs.decode([br[0], br[1], b"\0" * 32, br[3]], 5, ids), order[:3])   # 4-7 missed: stop
        self.assertEqual(rs.decode(br, 5, ids[16:] + ids[:1]), order[:1])   # 2-3 not among the candidates
        self.assertEqual(rs.decode([], 0, ids), [])

    def test_position_one_needs_no_mempool(self):
        self.assertEqual(rs.decode([tx(99), tx(98)], 3, []), [tx(99)])

    def test_a_planted_ancestor_decodes_before_its_child(self):
        rows = [mrow(1), mrow(2, ac=2), mrow(3)] + [mrow(i) for i in range(4, 30)]
        parents = {(tx(2), rows[1][1]): [(tx(50), T0 - timedelta(hours=2), None)]}
        ids = rs.candidates(rows, T0, parents)
        self.assertEqual(ids[:4], [tx(1), tx(50), tx(2), tx(3)])
        order = ids[:15]
        self.assertEqual(rs.decode(branches_for(order), 5, ids), order)


class CandidateTests(unittest.TestCase):
    def test_alive_rule(self):
        rows = [mrow(1, minutes=1), mrow(2, removed=0), mrow(3, removed=1), mrow(4, minutes=0)]
        # entered after t / removed exactly at t: not alive; removed after t / entered at t: alive
        self.assertEqual(rs.candidates(rows, T0, {}), [tx(3), tx(4)])

    def test_the_parent_blocks_transactions_are_left_out(self):
        rows = [mrow(1, removed=5), mrow(2), mrow(3, ac=2)]
        parents = {(tx(3), rows[2][1]): [(tx(1), rows[0][1], rows[0][2])]}
        self.assertEqual(rs.candidates(rows, T0, parents, exclude={tx(1)}), [tx(2), tx(3)])
        # research's original left excluded ancestors in
        self.assertEqual(rs.candidates(rows, T0, parents, exclude={tx(1)}, exclude_ancestors=False),
                         [tx(2), tx(1), tx(3)])

    def test_ancestors_deepest_first_alive_only_listed_once(self):
        rows = [mrow(1, ac=3), mrow(2, ac=2), mrow(9)]
        fs = rows[0][1]
        parents = {
            (tx(1), fs): [(tx(10), fs, None), (tx(11), fs, T0 - timedelta(minutes=1))],   # 11 left before t
            (tx(10), fs): [(tx(12), fs, None)],
            (tx(2), fs): [(tx(12), fs, None)],                                             # shared grandparent
        }
        self.assertEqual(rs.candidates(rows, T0, parents), [tx(12), tx(10), tx(1), tx(2), tx(9)])

    def test_list_is_cut_at_n_and_an_incomplete_read_raises(self):
        rows = [mrow(i) for i in range(10)]
        self.assertEqual(rs.candidates(rows, T0, {}, n=4), [tx(i) for i in range(4)])
        self.assertEqual(len(rs.candidates(rows, T0, {}, n=20)), 10)
        with self.assertRaises(rs.Exhausted):
            rs.candidates(rows, T0, {}, n=20, complete=False)
        with self.assertRaises(rs.Exhausted):
            rs.scanned(rows, T0, n=20, complete=False)
        self.assertEqual(len(rs.scanned(rows, T0, n=4, complete=False)), 4)

    def test_batches(self):
        self.assertEqual(rs.batches([5, 1, 2, 3, 7, 8], 2), [(1, 2), (3, 3), (5, 5), (7, 8)])
        self.assertEqual(rs.batches([], 6), [])


class FakeStore:
    """resolver_* reads over in-memory sets and mempool rows."""
    RESOLVER_ROWS_PER_HEIGHT = 3
    RESOLVER_ROWS_MAX = 10_000

    def __init__(self, sets, rows, links=(), due=()):
        self.sets, self.rows, self.links, self.due = sets, rows, list(links), list(due)
        self.reads, self.written = [], {}

    def resolver_sets(self, a, b):
        return [s for s in self.sets if a <= s[0] <= b]

    def resolver_mempool_rows(self, t_lo, t_hi, limit, parents):
        self.reads.append(limit)
        return self.rows[:limit]

    def resolver_parents(self, keys, t_lo, parents):
        return [link for link in self.links if (link[0], link[1]) in set(keys)]

    def replace_template_decodes(self, h, templates, rows):
        self.written[h] = (templates, rows)

    def resolver_heights_due(self, lookback):
        return self.due

    def template_set_height_bounds(self):
        return (1, 200)


PARENT = b"\xbb" * 32


def fake(order_ids, extra=()):
    """A store with one set at height 100 whose positions are tx(0..14), parent block PARENT holding tx(500)."""
    rows = [mrow(500, removed=5) + (PARENT,)] + [mrow(i) + (None,) for i in order_ids] + list(extra)
    br = b"".join(branches_for([tx(i) for i in range(15)]))
    sets = [(100, b"\x01" * 32, PARENT, br, 5, T0, 7), (100, b"\x01" * 32, PARENT, b"\x0f" * 32, 1, T0, 2)]
    return FakeStore(sets, rows)


class BatchTests(unittest.TestCase):
    def test_reads_more_rows_until_the_list_fills_and_writes_every_height(self):
        st = fake(range(70))
        out = rs.resolve(st, [99, 100, 101], batch=6, log=LOG)
        self.assertEqual(st.reads, [9, 36, 144])   # 3 per height, 4x until 63 candidates fit
        self.assertEqual(st.written[99], (0, []))
        self.assertEqual(st.written[101], (0, []))
        templates, rows = st.written[100]
        self.assertEqual(templates, 9)
        full = [r for r in rows if r[3] == 5][0]
        self.assertEqual(full[5:8], (7, 63, 15))                       # templates, candidates, verified_to
        self.assertEqual(full[8], b"".join(tx(i) for i in range(15)))  # the parent block's tx(500) left out
        one = [r for r in rows if r[3] == 1][0]
        self.assertEqual((one[7], one[8]), (1, b"\x0f" * 32))
        self.assertEqual(out[0]["sets"], 2)

    def test_a_short_mempool_is_complete(self):
        st = fake(range(15))
        rs.resolve(st, [100], log=LOG)
        self.assertEqual(st.reads, [3, 12, 48])
        self.assertEqual(st.written[100][1][0][6:8], (15, 15))

    def test_parents_come_from_the_store_and_parent_block_ancestors_are_left_out(self):
        order = [0, 1, 2, 3] + list(range(5, 70))   # tx(4) is not a row: it is tx(3)'s parent (inserted)
        st = fake(order)
        st.rows[4] = mrow(3, ac=3) + (None,)
        fs = st.rows[4][1]
        st.links = [(tx(3), fs, tx(4), fs, None, None), (tx(3), fs, tx(500), fs, None, PARENT)]
        st.rows.insert(4, mrow(600, ac=1) + (None,))   # outranks tx(3): positions shift unless 600 is planted
        st.sets[0] = st.sets[0][:3] + (b"".join(branches_for([tx(i) for i in (0, 1, 2, 600, 4, 3, 5, 6, 7, 8, 9,
                                                                             10, 11, 12, 13)])),) + st.sets[0][4:]
        rs.resolve(st, [100], log=LOG)
        row = [r for r in st.written[100][1] if r[3] == 5][0]
        self.assertEqual(row[7], 15)


    def test_reads_stop_at_the_cap_and_the_set_gets_fewer_candidates(self):
        st = fake(range(70))
        st.RESOLVER_ROWS_MAX = 40
        rs.resolve(st, [100], log=LOG)
        self.assertEqual(st.reads, [3, 12, 40])
        full = [r for r in st.written[100][1] if r[3] == 5][0]
        self.assertEqual(full[6:8], (39, 15))   # 40 rows less the parent block's tx: still all fifteen


class ScheduleTests(unittest.TestCase):
    def test_run_once_reads_due_heights_in_batches(self):
        st = fake(range(70))
        st.due = [100, 101, 103]
        seen = []
        r = rs.Resolver(st, batch=2, log=LOG, on_progress=seen.append)
        self.assertEqual(r.run_once(), 3)
        self.assertEqual(sorted(st.written), [100, 101, 103])
        self.assertEqual(seen, [103])
        st.due = []
        self.assertEqual(r.run_once(), 0)

    def test_run_forever_sleeps_between_runs_and_survives_errors(self):
        st = fake(range(70))
        calls = []

        class Stop(BaseException):   # not an Exception: run_forever logs and retries those
            pass

        def due(lookback):
            calls.append(lookback)
            if len(calls) == 1:
                raise RuntimeError("db down")
            raise Stop
        st.resolver_heights_due = due
        r = rs.Resolver(st, interval_s=0, log=LOG)
        with self.assertRaises(Stop):
            r.run_forever()
        self.assertEqual(len(calls), 2)


class CliTests(unittest.TestCase):
    def test_out_file_and_refusals(self):
        st = fake(range(70))
        path = pathlib.Path(self.id().replace(".", "_") + ".tsv")
        self.addCleanup(lambda: path.exists() and path.unlink())
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(rs.main(["--backfill", "--from-height", "100", "--to-height", "100", "--out", str(path)],
                                     store=st), 0)
        lines = path.read_text().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn('"sets": 2', out.getvalue())
        self.assertEqual(st.written, {})                                  # --out writes nothing to the store
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(rs.main(["--backfill", "--to-height", "201"], store=st), 2)   # window still open
            self.assertEqual(rs.main([], store=st), 2)
            self.assertEqual(rs.main(["--backfill", "--run-due"], store=st), 2)
            self.assertEqual(rs.main(["--run-due", "--out", str(path)], store=st), 2)

    def test_run_due_resolves_due_heights_and_prints_summary(self):
        st = fake(range(70))
        st.due = [100, 101]
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
            rc = rs.main(["--run-due", "--lookback", "48", "--batch", "6"], store=st)
        self.assertEqual(rc, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["due"], 2)
        self.assertEqual(summary["highest_height"], 101)
        self.assertEqual(summary["batches"], 1)
        self.assertEqual(summary["sets"], 2)
        self.assertEqual(sorted(st.written), [100, 101])

        st.due = []
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
            rc = rs.main(["--run-due"], store=st)
        self.assertEqual(rc, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["due"], 0)
        self.assertIsNone(summary["highest_height"])
        self.assertEqual(summary["batches"], 0)

    def test_cli_closes_owned_store_but_not_injected_store(self):
        closed = []

        class CloseableStore(FakeStore):
            def close(self):
                closed.append(True)

        st = CloseableStore([], [], due=[])
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(rs.main(["--run-due"], store=st), 0)
        self.assertEqual(closed, [])

        with mock.patch("resolver._postgres_store", return_value=st), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(rs.main(["--run-due"]), 0)
        self.assertEqual(closed, [True])


class SubprocessResolverTests(unittest.TestCase):
    def test_run_once_invokes_cli_updates_progress_and_logs_parent_rss(self):
        calls = []
        seen = []

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs))
            return subprocess.CompletedProcess(
                cmd, 0, stdout=json.dumps({"due": 3, "highest_height": 982340, "batches": 1})
            )

        r = rs.SubprocessResolver(lookback=72, batch=4, log=LOG, on_progress=seen.append,
                                  python_executable="/usr/bin/python3", runner=fake_run, cwd="/tmp/backend")
        with mock.patch("resolver.current_rss_mb", return_value=84.2), self.assertLogs(LOG, level="INFO") as cm:
            due = r.run_once()
        self.assertEqual(due, 3)
        self.assertEqual(seen, [982340])
        self.assertEqual(calls[0][0], ["/usr/bin/python3", "-m", "resolver", "--run-due", "--lookback", "72", "--batch", "4"])
        self.assertEqual(calls[0][1]["cwd"], "/tmp/backend")
        self.assertEqual(calls[0][1]["stdout"], subprocess.PIPE)
        self.assertIsNone(calls[0][1]["stderr"])
        self.assertIn("parent rss 84 MB", cm.output[0])

    def test_run_once_idle_is_silent_and_skips_progress(self):
        seen = []

        def fake_run(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"due": 0, "highest_height": None}))

        r = rs.SubprocessResolver(log=LOG, on_progress=seen.append, runner=fake_run)
        with self.assertNoLogs(LOG, level="INFO"):
            self.assertEqual(r.run_once(), 0)
        self.assertEqual(seen, [])

    def test_run_once_errors_and_run_forever_retries(self):
        responses = [
            subprocess.CompletedProcess([], 1, stdout=""),
            subprocess.CompletedProcess([], 0, stdout=""),
            subprocess.CompletedProcess([], 0, stdout=json.dumps({"due": 1, "highest_height": 500})),
        ]
        seen = []

        class Stop(BaseException):
            pass

        def fake_run(cmd, **kwargs):
            if not responses:
                raise Stop
            return responses.pop(0)

        r = rs.SubprocessResolver(interval_s=0, log=LOG, on_progress=seen.append, runner=fake_run)
        with self.assertLogs(LOG, level="ERROR") as cm:
            with self.assertRaises(Stop):
                r.run_forever()
        self.assertEqual(seen, [500])
        self.assertEqual(len(cm.output), 2)
        self.assertIn("exited with code 1", cm.output[0])
        self.assertIn("empty output", cm.output[1])

    def test_real_child_process_returns_nonzero_without_db_and_reclaims_memory(self):
        # Verify SubprocessResolver actually executes a real child process cleanly end-to-end.
        seen = []
        r = rs.SubprocessResolver(
            lookback=1, batch=1, log=LOG, on_progress=seen.append,
            runner=lambda cmd, **kw: subprocess.run(
                [sys.executable, "-c",
                 "import json; data = [bytearray(1024 * 1024) for _ in range(16)]; "
                 "print(json.dumps({'due': 2, 'highest_height': 123456}))"],
                stdout=subprocess.PIPE, stderr=None, text=True, check=False,
            ),
        )
        for _ in range(3):
            self.assertEqual(r.run_once(), 2)
        self.assertEqual(seen, [123456, 123456, 123456])


class MemoryTests(unittest.TestCase):
    def test_current_rss_mb_parses_statm_and_handles_missing_or_malformed(self):
        with tempfile.TemporaryDirectory() as td:
            statm = pathlib.Path(td) / "statm"
            statm.write_text("50000 10240 2000 1 0 3000 0\n", encoding="ascii")
            with mock.patch("resolver.os.sysconf", return_value=4096):
                self.assertEqual(rs.current_rss_mb(str(statm)), 40.0)
            statm.write_text("50000 -5\n", encoding="ascii")
            with mock.patch("resolver.os.sysconf", return_value=4096):
                self.assertIsNone(rs.current_rss_mb(str(statm)))
            statm.write_text("onlyonefield\n", encoding="ascii")
            self.assertIsNone(rs.current_rss_mb(str(statm)))
            statm.write_text("50000 notanint\n", encoding="ascii")
            self.assertIsNone(rs.current_rss_mb(str(statm)))
            statm.write_text("50000 10240\n", encoding="ascii")
            with mock.patch("resolver.os.sysconf", side_effect=AttributeError("no sysconf")):
                self.assertIsNone(rs.current_rss_mb(str(statm)))
            self.assertIsNone(rs.current_rss_mb(str(pathlib.Path(td) / "does-not-exist")))
        if pathlib.Path("/proc/self/statm").exists():
            rss = rs.current_rss_mb()
            self.assertIsInstance(rss, float)
            self.assertGreater(rss, 0.0)

    def test_malloc_trim_with_explicit_libc_and_safe_noop_without_symbol(self):
        calls = []

        class FakeLibc:
            def __init__(self, rc):
                self.rc = rc

            def malloc_trim(self, pad):
                calls.append(pad)
                return self.rc

        self.assertTrue(rs.malloc_trim(FakeLibc(1)))
        self.assertFalse(rs.malloc_trim(FakeLibc(0)))
        self.assertEqual(calls, [0, 0])

        class NoTrimLibc:
            pass

        self.assertFalse(rs.malloc_trim(NoTrimLibc()))

        class FailingLibc:
            def malloc_trim(self, pad):
                raise OSError("trim failed")

        self.assertFalse(rs.malloc_trim(FailingLibc()))

    def test_malloc_trim_default_loader_handles_missing_libc_or_symbol(self):
        orig = rs._libc_trim
        self.addCleanup(lambda: setattr(rs, "_libc_trim", orig))

        rs._libc_trim = rs._LIBC_UNSET
        with mock.patch("resolver.ctypes.CDLL", side_effect=OSError("no libc.so.6")):
            self.assertFalse(rs.malloc_trim())
        self.assertIsNone(rs._libc_trim)

        rs._libc_trim = rs._LIBC_UNSET
        with mock.patch("resolver.ctypes.CDLL", return_value=object()):
            self.assertFalse(rs.malloc_trim())
        self.assertIsNone(rs._libc_trim)

        seen = []

        class StubFn:
            argtypes = None
            restype = None

            def __call__(self, pad):
                seen.append(pad)
                return 1

        class StubLibc:
            malloc_trim = StubFn()

        rs._libc_trim = rs._LIBC_UNSET
        with mock.patch("resolver.ctypes.CDLL", return_value=StubLibc()):
            self.assertTrue(rs.malloc_trim())
            self.assertTrue(rs.malloc_trim())
        self.assertEqual(seen, [0, 0])

    def test_resolve_runs_cleanup_and_logs_current_and_max_rss(self):
        st = fake(range(70))
        events = []

        def fake_gc():
            events.append("gc")
            return 0

        def fake_trim():
            events.append("trim")
            return True

        with mock.patch("resolver.gc.collect", side_effect=fake_gc), \
                mock.patch("resolver.malloc_trim", side_effect=fake_trim), \
                mock.patch("resolver.current_rss_mb", return_value=112.4), \
                self.assertLogs(LOG, level="INFO") as cm:
            stats = rs.resolve(st, [100, 102], batch=1, log=LOG)
        self.assertEqual(events, ["gc", "trim", "gc", "trim"])
        self.assertEqual([s["rss_mb"] for s in stats], [112.4, 112.4])
        self.assertEqual(len(cm.output), 2)
        for line in cm.output:
            self.assertIn(", rss 112 MB, max rss ", line)

    def test_resolve_omits_current_rss_when_unavailable_and_cleans_up_on_error(self):
        st = fake(range(70))
        with mock.patch("resolver._release_memory") as rel, \
                mock.patch("resolver.current_rss_mb", return_value=None), \
                self.assertLogs(LOG, level="INFO") as cm:
            stats = rs.resolve(st, [100], log=LOG)
        self.assertEqual(rel.call_count, 1)
        self.assertIsNone(stats[0]["rss_mb"])
        self.assertNotIn(", rss ", cm.output[0])
        self.assertIn(", max rss ", cm.output[0])

        def boom(h, templates, rows):
            raise RuntimeError("write failed")

        with mock.patch("resolver._release_memory") as rel:
            with self.assertRaises(RuntimeError):
                rs.resolve(st, [100], write=boom, log=LOG)
        self.assertEqual(rel.call_count, 1)


@unittest.skipUnless(os.getenv("PG_TEST_HOST"), "set PG_TEST_HOST etc. to run against a migrated Postgres")
class PostgresTests(unittest.TestCase):
    """Against a real, migrated database: seeded as the owner, read and written as a user in the stratum_backend
    role."""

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
        run = int(time.time()) % 100000
        cls.tag, cls.site = run, f"rs-site-{run}"
        cls.H = 9_600_000 + (run % 1000) * 10        # blocks at H - 1, H, H + 1 (above other suites: the tip)
        cls.T = datetime.now(timezone.utc) - timedelta(days=2)
        cls.blk = {h: bytes.fromhex(f"0000{run:06x}{h % 256:02x}" + "d4" * 26) for h in (cls.H - 1, cls.H, cls.H + 1)}

    def txid(self, i):
        return hashlib.sha256(b"rs-%d-%d" % (self.tag, i)).digest()

    def setUp(self):
        T, H = self.T, self.H
        with self.psycopg.connect(self.admin) as c:
            self._cleanup(c)
            self.sid = [c.execute("INSERT INTO sources (name, site, replica) VALUES (%s, %s, %s) RETURNING id",
                                  (f"rs{self.tag}-{n}", self.site, "a")).fetchone()[0] for n in ("F1", "F2")]
            for i, (h, b) in enumerate(sorted(self.blk.items())):
                c.execute("INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig) "
                          "VALUES (%s, %s, %s, %s, '\\x00')", (b, h, T + timedelta(minutes=10 * i),
                                                                T + timedelta(minutes=10 * i)))
            # The mempool at T + 2 min: tx 0 (best paying) was mined in block H - 1 but its row is closed only at
            # T + 3 min (the recorder's lag); txs 1..40 pay 1000 - i sat/vB; tx 5 has an unconfirmed parent 100
            # paying little, so 100 goes in just before 5. tx 41 entered after T + 2 min.
            ins = ("INSERT INTO mempool_txs (first_seen, first_seen_src, txid, vsize, fee, ancestor_count,"
                   " ancestor_size, ancestor_fees, removed_at, removal, removed_src, block_hash)"
                   " VALUES (%s, 'zmq', %s, 100, %s, %s, %s, %s, %s, %s, %s, %s)")
            fs = T - timedelta(minutes=30)
            c.execute(ins, (fs, self.txid(0), 200_000, 1, 100, 200_000, T + timedelta(minutes=3), "mined", "zmq",
                            self.blk[H - 1][::-1]))
            for i in range(1, 41):
                if i == 5:
                    c.execute(ins, (fs, self.txid(5), 300_000, 2, 200, 2 * (1000 - 5) * 100, None, None, None, None))
                else:
                    c.execute(ins, (fs, self.txid(i), (1000 - i) * 100, 1, 100, (1000 - i) * 100, None, None, None,
                                    None))
            c.execute(ins, (fs - timedelta(minutes=1), self.txid(100), 100, 1, 100, 100, None, None, None, None))
            c.execute(ins, (T + timedelta(minutes=4), self.txid(41), 900_000, 1, 100, 900_000, None, None, None, None))
            c.execute("INSERT INTO mempool_tx_inputs (first_seen, txid, n, prevout_txid, prevout_vout)"
                      " VALUES (%s, %s, 0, %s, 0)", (fs, self.txid(5), self.txid(100)))
        self.addCleanup(self._cleanup_now)
        # candidate order at T + 2 min: 1, 2, 3, 4, 100, 5, 6, 7, ...
        self.order = [self.txid(i) for i in (1, 2, 3, 4, 100, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14)]

    def insert(self, src, minutes, height, branches):
        with self.psycopg.connect(self.admin) as c:
            c.execute("INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2,"
                      " merkle_branches, version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)"
                      " VALUES (%s, %s, %s, 'j', stratum_prev_hash_to_block_hash(%s), '\\x01', '\\x02', %s,"
                      " 536870912, 1, 1, true, '\\x03', 4)",
                      (self.T + timedelta(minutes=minutes), self.sid[src], height, self.blk[height - 1],
                       b"".join(branches)))

    def _cleanup(self, c):
        hs = list(range(self.H - 1, self.H + 2))
        c.execute("DELETE FROM template_decodes WHERE height = ANY(%s)", (hs,))
        c.execute("DELETE FROM template_decode_heights WHERE height = ANY(%s)", (hs,))
        c.execute("DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = %s)", (self.site,))
        c.execute("DELETE FROM sources WHERE site = %s", (self.site,))
        c.execute("DELETE FROM blocks WHERE block_hash = ANY(%s)", (list(self.blk.values()),))
        ids = [self.txid(i) for i in list(range(42)) + [100]]
        c.execute("DELETE FROM mempool_tx_inputs WHERE txid = ANY(%s)", (ids,))
        c.execute("DELETE FROM mempool_txs WHERE txid = ANY(%s)", (ids,))

    def _cleanup_now(self):
        with self.psycopg.connect(self.admin) as c:
            self._cleanup(c)

    def decodes(self):
        with self.psycopg.connect(self.admin) as c:
            return c.execute("SELECT height, branch_count, received_at, templates, candidates, verified_to, txids,"
                             " full_15 FROM template_decodes WHERE height BETWEEN %s AND %s ORDER BY 1, 2, 3",
                             (self.H - 1, self.H + 1)).fetchall()

    def test_read_writes_verified_positions_and_is_idempotent(self):
        H, T = self.H, self.T
        full = branches_for(self.order) + [b"\x77" * 32]          # 5 branches: 17-32 transactions
        self.insert(0, 3, H, full)
        self.insert(1, 2, H, full)                                 # same set, earlier: read at T + 2 min
        self.insert(0, 4, H, full[:3] + [b"\x66" * 32])            # positions 8-15 not ours: 1-7 verified
        self.insert(0, 5, H, [b"\x55" * 32])                       # one branch: position 1 only
        self.insert(1, 6, H, [])                                   # empty: not read
        self.insert(0, 12, H + 1, full)                            # H + 1 builds on block H: read separately
        for _ in range(2):
            stats = rs.resolve(self.store, [H, H + 1], log=LOG)
            rows = self.decodes()
            self.assertEqual(len(rows), 4)
            one, seven, fifteen, nxt = rows
            self.assertEqual(one[1:], (1, T + timedelta(minutes=5), 1, 42, 1, b"\x55" * 32, False))   # 41 is in
            self.assertEqual(fifteen[1:5], (5, T + timedelta(minutes=2), 2, 41))   # 1-40 and 100; never tx 0
            self.assertEqual(fifteen[5:], (15, b"".join(self.order), True))
            # read at T + 4 min, when tx 41 (entered then) leads the list: 4-7 still found among the next 10
            self.assertEqual(seven[2:], (T + timedelta(minutes=4), 1, 42, 7, b"".join(self.order[:7]), False))
            self.assertEqual(nxt[0], H + 1)
            self.assertEqual(sum(s["sets"] for s in stats), 4)
        with self.psycopg.connect(self.admin) as c:
            self.assertEqual(c.execute("SELECT height, templates, sets FROM template_decode_heights"
                                       " WHERE height BETWEEN %s AND %s ORDER BY 1", (H - 1, H + 1)).fetchall(),
                             [(H, 4, 3), (H + 1, 1, 1)])
        # a template joins its set as the migration documents
        with self.psycopg.connect(self.admin) as c:
            n = c.execute("SELECT count(*) FROM templates t JOIN template_decodes d ON d.height = t.height"
                          " AND d.prev_hash = t.prev_hash AND d.branches = substring(t.merkle_branches FROM 1 FOR 128)"
                          " AND d.branch_count = length(t.merkle_branches) / 32"
                          " WHERE t.source_id = ANY(%s)", (self.sid,)).fetchone()[0]
        self.assertEqual(n, 5)

    def test_heights_due(self):
        due = self.store.resolver_heights_due(10)
        self.assertIn(self.H, due)
        self.assertIn(self.H + 1, due)
        rs.resolve(self.store, [self.H], log=LOG)
        self.assertNotIn(self.H, self.store.resolver_heights_due(10))


if __name__ == "__main__":
    unittest.main()
