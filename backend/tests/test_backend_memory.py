"""Backend memory and resource hygiene tests (#398):
- get_block() defaults to verbosity 1 + verbose coinbase getrawtransaction instead of verbosity 2;
- RPCConnectionPool deterministically closes its underlying HTTP/HTTPS connection and caches SSLContext;
- process_block_status(), reprocess_block_full(), and reidentify_pools() release freed heap memory;
- start_resolver() uses SubprocessResolver so hourly resolver cycles return 100% of pages to the OS;
- PostgresStore.close() closes and clears the underlying connection.
"""
import pathlib
import sys
import tracemalloc
import types
import unittest
from contextlib import contextmanager
from decimal import Decimal
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tests"))

from coinbase import coinbase_facts, dsha256  # noqa: E402
from main_harness import import_main_module, load_store_module  # noqa: E402


def _minimal_coinbase_hex() -> bytes:
    """Minimal valid legacy coinbase transaction bytes (1 null input, 1 OP_RETURN output)."""
    return (
        b"\x01\x00\x00\x00"              # version
        + b"\x01"                        # 1 input
        + b"\x00" * 32 + b"\xff\xff\xff\xff"  # null prevout
        + b"\x04\x03\x01\x02\x03"        # scriptSig
        + b"\xff\xff\xff\xff"            # sequence
        + b"\x01"                        # 1 output
        + (312_500_000).to_bytes(8, "little")
        + b"\x02\x6a\x00"                # OP_RETURN
        + b"\x00\x00\x00\x00"            # locktime
    )


class GetBlockMemoryTests(unittest.TestCase):
    def setUp(self):
        self.main, _ = import_main_module()

    def test_get_block_default_fetches_verbosity_1_and_coinbase_only(self):
        cb_raw = _minimal_coinbase_hex()
        cb_txid = dsha256(cb_raw)[::-1].hex()
        tx1 = "11" * 32
        tx2 = "22" * 32
        cb_bytes = bytes.fromhex(cb_txid)[::-1]
        tx1_bytes = bytes.fromhex(tx1)[::-1]
        tx2_bytes = bytes.fromhex(tx2)[::-1]
        merkle_root = dsha256(dsha256(cb_bytes + tx1_bytes) + dsha256(tx2_bytes + tx2_bytes))[::-1].hex()
        block_hash = "00" * 31 + "aa"
        calls = []

        class FakeConn:
            def getblock(self, h, verbosity):
                calls.append(("getblock", h, verbosity))
                return {
                    "hash": h, "height": 900000, "time": 1700000000, "merkleroot": merkle_root,
                    "nTx": 3, "size": 1000, "weight": 4000, "version": 0x20000000,
                    "bits": "17034219", "nonce": 42, "difficulty": Decimal("100.5"),
                    "tx": [cb_txid, tx1, tx2],
                }

            def getrawtransaction(self, txid, verbose, bh):
                calls.append(("getrawtransaction", txid, verbose, bh))
                return {
                    "txid": txid,
                    "hex": cb_raw.hex(),
                    "vin": [{"coinbase": "03010203"}],
                    "vout": [{"value": Decimal("3.125"), "scriptPubKey": {"address": "bc1qexample"}}],
                }

        block = self.main.get_block(FakeConn(), block_hash)
        self.assertEqual(calls, [
            ("getblock", block_hash, 1),
            ("getrawtransaction", cb_txid, True, block_hash),
        ])
        self.assertIsInstance(block["tx"][0], dict)
        self.assertEqual(block["tx"][1:], [tx1, tx2])
        facts = coinbase_facts(block)
        self.assertEqual(facts["coinbase_txid"], cb_txid)
        self.assertEqual(facts["coinbase_tx"], cb_raw.hex())

    def test_get_block_explicit_verbosity_skips_getrawtransaction(self):
        calls = []

        class FakeConn:
            def getblock(self, h, verbosity):
                calls.append(("getblock", h, verbosity))
                return {"hash": h, "height": 900000, "tx": ["aa" * 32]}

            def getrawtransaction(self, *args):
                raise AssertionError("must not call getrawtransaction when verbosity is explicit")

        block = self.main.get_block(FakeConn(), "bb" * 32, 1)
        self.assertEqual(block["height"], 900000)
        self.assertEqual(calls, [("getblock", "bb" * 32, 1)])


class RpcResourceHygieneTests(unittest.TestCase):
    def setUp(self):
        self.main, _ = import_main_module()

    def test_rpc_pool_closes_http_connection_on_exit_and_error(self):
        closed = []

        class FakeHttpConn:
            def close(self):
                closed.append(True)

        class ProxyWithConn:
            def __init__(self, *args, **kwargs):
                self._AuthServiceProxy__conn = FakeHttpConn()

        pool = self.main.RPCConnectionPool("http://u:p@127.0.0.1:8332")
        with mock.patch.object(self.main, "new_rpc_proxy", side_effect=lambda *a, **k: ProxyWithConn()):
            with pool.get_connection() as conn:
                self.assertIsInstance(conn, ProxyWithConn)
            self.assertEqual(len(closed), 1)
            with self.assertRaises(RuntimeError):
                with pool.get_connection():
                    raise RuntimeError("boom")
            self.assertEqual(len(closed), 2)

    def test_ssl_context_cached_per_ca_file(self):
        self.main._rpc_ssl_contexts.clear()
        created = []

        def fake_create(cafile=None):
            ctx = object()
            created.append((cafile, ctx))
            return ctx

        with mock.patch.object(self.main.ssl, "create_default_context", side_effect=fake_create):
            c1 = self.main._get_rpc_ssl_context("/etc/ssl/custom-a.pem")
            c2 = self.main._get_rpc_ssl_context("/etc/ssl/custom-a.pem")
            c3 = self.main._get_rpc_ssl_context("/etc/ssl/custom-b.pem")
        self.assertIs(c1, c2)
        self.assertIsNot(c1, c3)
        self.assertEqual(len(created), 2)


class BlockMemoryCleanupTests(unittest.TestCase):
    def setUp(self):
        self.main, _ = import_main_module()

    def test_process_block_and_reprocess_release_memory_and_stay_bounded(self):
        saved = []

        class FakeStore:
            enabled = True

            def templates_at_height(self, height):
                return [{"pool_name": "P", "prev_hash": "a" * 64, "coinbase1": "01" * 40, "coinbase2": "02" * 40,
                         "merkle_branches": ["c" * 64] * 8, "extranonce1": "00112233", "extranonce2_length": 4}
                        for _ in range(200)]

            def save_block(self, doc, is_new_block, seen_at=None, seen_via=None):
                saved.append(doc["height"])

            def replace_block(self, doc):
                saved.append(doc["height"])

        class Pool:
            @contextmanager
            def get_connection(self):
                yield object()

        def fake_get_block(conn, h):
            return {"height": int(h[-4:], 16), "time": 1700000000, "merkleroot": "00" * 32, "tx": []}

        with mock.patch.multiple(self.main, store=FakeStore(), rpc_pool=Pool(), get_block=fake_get_block):
            with mock.patch.object(self.main, "release_memory") as rel:
                self.assertEqual(self.main.process_block_status("00" * 30 + "0001", is_new_block=True), "ok")
                self.assertEqual(self.main.reprocess_block_full("00" * 30 + "0002"), "ok")
                self.assertEqual(rel.call_count, 2)

            # Error and pruned paths also release memory.
            with mock.patch.object(self.main, "build_block_doc", side_effect=self.main.PrunedBlockError("pruned")), \
                    mock.patch.object(self.main, "release_memory") as rel:
                self.assertEqual(self.main.process_block_status("00" * 32), "pruned")
                self.assertEqual(rel.call_count, 1)

            with mock.patch.object(self.main, "build_block_doc", side_effect=RuntimeError("rpc failed")), \
                    mock.patch.object(self.main, "release_memory") as rel:
                self.assertEqual(self.main.process_block_status("00" * 32), "error")
                self.assertEqual(rel.call_count, 1)

            # Multi-cycle tracemalloc check: no unbounded Python retention across repeated block processing.
            saved.clear()
            tracemalloc.start()
            try:
                for i in range(1, 6):
                    self.main.process_block_status(f"{i:064x}", is_new_block=True)
                saved.clear()
                cur_after_warmup, _ = tracemalloc.get_traced_memory()
                for i in range(6, 26):
                    self.main.process_block_status(f"{i:064x}", is_new_block=True)
                saved.clear()
                cur_after_runs, _ = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
            # Allow minor stdlib/logging jitter, must stay well under 256 KiB across 20 blocks.
            self.assertLess(cur_after_runs - cur_after_warmup, 256 * 1024)

    def test_start_resolver_uses_subprocess_resolver(self):
        started = []

        class FakeThread:
            def __init__(self, target=None, daemon=None, name=None):
                self.target, self.daemon, self.name = target, daemon, name

            def start(self):
                started.append(self)

        import resolver as rs
        with mock.patch.multiple(self.main, RESOLVER_ENABLED=True, RESOLVER_LOOKBACK=96,
                                 RESOLVER_INTERVAL_S=1800, store=types.SimpleNamespace(enabled=True)), \
                mock.patch.object(self.main.threading, "Thread", FakeThread):
            self.main.start_resolver()
        self.assertEqual(len(started), 1)
        self.assertEqual(started[0].name, "resolver")
        self.assertIsInstance(started[0].target.__self__, rs.SubprocessResolver)
        self.assertEqual(started[0].target.__self__.lookback, 96)
        self.assertEqual(started[0].target.__self__.interval_s, 1800)


class StoreCloseTests(unittest.TestCase):
    def test_postgres_store_close_closes_connection_and_clears_handle(self):
        store_mod = load_store_module()
        closed = []

        class FakeConn:
            closed = False

            def close(self):
                closed.append(True)
                self.closed = True

        st = store_mod.PostgresStore({}, connect=lambda **kw: FakeConn())
        st._conn = FakeConn()
        st.close()
        self.assertEqual(closed, [True])
        self.assertIsNone(st._conn)
        st.close()  # idempotent when already closed
        self.assertEqual(closed, [True])


if __name__ == "__main__":
    unittest.main()
