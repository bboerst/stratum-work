"""Tests for check_conventions.py: python3 -m unittest discover tools"""
import tempfile
import unittest
from pathlib import Path

import check_conventions as cc


def repo(files: dict[str, str]) -> Path:
    root = Path(tempfile.mkdtemp())
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    return root


class TemplatesWindow(unittest.TestCase):
    def check(self, text, name="backend/x.py"):
        return cc.check_templates_window(Path(name), text)

    def test_unbounded_height_read_fails(self):
        out = self.check('q = """SELECT * FROM templates WHERE height = %s"""\n')
        self.assertEqual(len(out), 1)
        self.assertIn("backend/x.py:1: templates-window", out[0])

    def test_bounded_read_passes(self):
        self.assertEqual(self.check(
            'q = """SELECT * FROM templates WHERE height = %s AND received_at BETWEEN %s AND %s"""'), [])

    def test_join_in_a_ts_template_literal(self):
        ts = "const q = `SELECT b.x\n  FROM blocks b JOIN templates t ON t.height = b.height`;\n"
        self.assertEqual(len(self.check(ts, "web/lib/db/x.ts")), 1)

    def test_statements_are_judged_separately(self):
        text = ('a = """SELECT 1 FROM templates WHERE received_at > now()"""\n'
                'b = """SELECT 2 FROM templates WHERE height = 5"""\n')
        out = self.check(text)
        self.assertEqual([o.split(":")[1] for o in out], ["2"])

    def test_opt_out_with_reason(self):
        self.assertEqual(self.check(
            'q = """-- unbounded-ok: one-off backfill over all history\nSELECT * FROM templates"""'), [])

    def test_comments_and_prose_are_ignored(self):
        self.assertEqual(self.check("// rows written separately from templates, so a problem\n", "c/x.go"), [])
        self.assertEqual(self.check("# read from templates later\n"), [])

    def test_inserts_are_not_reads(self):
        self.assertEqual(self.check('q = """INSERT INTO templates (a) VALUES (1)"""'), [])


class SettingsDoc(unittest.TestCase):
    def run_on(self, files):
        root = repo(files)
        return cc.check_settings_doc(root, list(cc.code_files(root)))

    def test_undocumented_setting_fails(self):
        out = self.run_on({"backend/a.py": 'import os\nX = os.environ.get("NEW_KNOB", "1")\n', ".env.example": ""})
        self.assertTrue(any("backend/a.py:2: settings-doc: NEW_KNOB" in o for o in out), out)

    def test_documented_in_env_example_compose_or_markdown_passes(self):
        for doc in (".env.example", "docker-compose.yml", "backend/README.md"):
            out = self.run_on({"web/a.ts": "const x = process.env.NEW_KNOB;\n", doc: "# NEW_KNOB=1\n"})
            self.assertFalse(any("NEW_KNOB" in o for o in out), (doc, out))

    def test_go_reads_are_seen(self):
        out = self.run_on({"collector-go/m.go": 'v := os.Getenv("GO_KNOB")\n'})
        self.assertTrue(any("GO_KNOB" in o for o in out))

    def test_tests_are_not_scanned(self):
        out = self.run_on({"backend/tests/test_a.py": 'os.environ.get("ONLY_IN_TESTS")\n',
                           "web/lib/__tests__/a.test.ts": "process.env.ONLY_IN_TESTS\n"})
        self.assertFalse(any("ONLY_IN_TESTS" in o for o in out), out)

    def test_baseline_entries_must_still_be_needed(self):
        name = sorted(cc.SETTINGS_BASELINE)[0]
        out = self.run_on({"backend/a.py": f'os.environ.get("{name}")\n', "README.md": f"{name} does x\n"})
        self.assertTrue(any(f"{name} is documented now" in o for o in out), out)
        self.assertTrue(any("is no longer read" in o for o in out))   # the rest of the baseline, unused here


class Scope(unittest.TestCase):
    def test_data_layer_is_scanned_but_top_level_db_and_docs_are_not(self):
        root = repo({"web/lib/db/q.ts": "", "db/fixture.sql": "", "docs/x.py": "", "backend/x.py": ""})
        self.assertEqual(sorted(str(p.relative_to(root)) for p in cc.code_files(root)),
                         ["backend/x.py", "web/lib/db/q.ts"])


GOOD_MIGRATION = "-- migrate:up\nCREATE TABLE t (i int);\n\n-- migrate:down\nDROP TABLE t;\n"
SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"
DIG = "@sha256:" + "a" * 64


class Migrations(unittest.TestCase):
    def run_on(self, name, text):
        return cc.check_migrations(repo({f"db/migrations/{name}": text}))

    def test_good_migration_passes(self):
        self.assertEqual(self.run_on("20270101000001_t.sql", GOOD_MIGRATION), [])
        self.assertEqual(self.run_on("20270101000001_t.sql", GOOD_MIGRATION.replace(
            "migrate:up", "migrate:up transaction:false")), [])

    def test_empty_down_fails(self):
        out = self.run_on("20270101000001_t.sql", "-- migrate:up\nCREATE TABLE t (i int);\n-- migrate:down\n-- nothing\n")
        self.assertEqual(len(out), 1)
        self.assertIn(":3: migrations: `-- migrate:down` is empty", out[0])

    def test_missing_or_misordered_markers_fail(self):
        for text in ("CREATE TABLE t (i int);\n", "-- migrate:up\nCREATE TABLE t (i int);\n",
                     "-- migrate:down\nDROP TABLE t;\n-- migrate:up\nCREATE TABLE t (i int);\n",
                     GOOD_MIGRATION + "-- migrate:down\nSELECT 1;\n"):
            self.assertEqual(len(self.run_on("20270101000001_t.sql", text)), 1, text)

    def test_bad_name_fails(self):
        self.assertIn("migrations: name", self.run_on("2027_t.sql", GOOD_MIGRATION)[0])

    def test_grant_to_public_fails_revoke_passes(self):
        bad = GOOD_MIGRATION.replace("CREATE TABLE t (i int);", "CREATE TABLE t (i int);\nGRANT SELECT ON t\n  TO stratum_web, PUBLIC;")
        out = self.run_on("20270101000001_t.sql", bad)
        self.assertEqual(len(out), 1)
        self.assertIn(":3: migrations: grants to PUBLIC", out[0])
        ok = GOOD_MIGRATION.replace("CREATE TABLE t (i int);", "CREATE TABLE t (i int);\nREVOKE ALL ON t FROM PUBLIC;\n"
                                    "GRANT SELECT ON t TO stratum_web;")
        self.assertEqual(self.run_on("20270101000001_t.sql", ok), [])

    def _git_repo(self, files):
        import subprocess
        root = repo(files)
        for cmd in (["git", "init", "-q", "-b", "main"],
                    ["git", "config", "user.email", "t@example.com"],
                    ["git", "config", "user.name", "test"],
                    ["git", "add", "-A"],
                    ["git", "commit", "-q", "-m", "base"]):
            subprocess.run(cmd, cwd=root, check=True)
        return root

    def test_append_only_allows_new_migration_and_fails_edit_or_delete(self):
        root = self._git_repo({"db/migrations/20270101000001_init.sql": GOOD_MIGRATION})
        # Adding a new migration passes
        (root / "db/migrations/20270102000001_more.sql").write_text(GOOD_MIGRATION)
        self.assertEqual(cc.check_migrations_append_only(root, "HEAD"), [])
        # Editing an existing migration fails
        (root / "db/migrations/20270101000001_init.sql").write_text(GOOD_MIGRATION + "-- edit\n")
        out = cc.check_migrations_append_only(root, "HEAD")
        self.assertEqual(len(out), 1)
        self.assertIn("migrations-append-only: existing migration was modified", out[0])
        # Deleting an existing migration fails
        (root / "db/migrations/20270101000001_init.sql").unlink()
        out = cc.check_migrations_append_only(root, "HEAD")
        self.assertEqual(len(out), 1)
        self.assertIn("migrations-append-only: existing migration was deleted", out[0])


class Pinned(unittest.TestCase):
    def wf(self, text):
        return cc.check_pinned(repo({".github/workflows/w.yml": text}))

    def test_pinned_workflow_passes(self):
        self.assertEqual(self.wf(f"jobs:\n  a:\n    container:\n      image: python:3.13{DIG}\n    steps:\n"
                                 f"      - uses: actions/checkout@{SHA} # v7\n      - uses: ./.github/actions/x\n"
                                 "      - uses: docker://alpine" + DIG + "\n"), [])

    def test_tag_and_branch_refs_fail(self):
        out = self.wf("steps:\n  - uses: actions/checkout@v4\n  - name: x\n    uses: 'org/act@main'\n")
        self.assertEqual([o.split(":")[1] for o in out], ["2", "4"])

    def test_image_without_digest_fails(self):
        out = self.wf("services:\n  pg:\n    image: postgres:18\n")
        self.assertEqual(len(out), 1)
        self.assertIn("image `postgres:18` has no digest", out[0])

    def test_dockerfile(self):
        ok = f"FROM golang:1.27{DIG} AS build\nRUN go build\nFROM build AS test\nFROM scratch\n"
        self.assertEqual(cc.check_pinned(repo({"c/Dockerfile": ok})), [])
        out = cc.check_pinned(repo({"c/Dockerfile": "FROM --platform=$BUILDPLATFORM node:24-alpine AS b\n"}))
        self.assertEqual(len(out), 1)
        self.assertIn("c/Dockerfile:1: pinned: base image `node:24-alpine`", out[0])


class MachineValues(unittest.TestCase):
    def run_on(self, files):
        return cc.check_machine_values(repo(files))

    def test_documentation_loopback_and_cidr_pass(self):
        self.assertEqual(self.run_on({"README.md": "listen on 0.0.0.0 or 127.0.0.1; e.g. 192.0.2.1, 198.51.100.7, "
                                                   "203.0.113.5; allow 172.16.0.0/12 and 10.0.0.0/8\n"}), [])

    def test_real_addresses_fail(self):
        tailnet, public = ".".join(["100", "101", "102", "103"]), ".".join(["8"] * 4)   # split: this file is scanned too
        out = self.run_on({"backend/x.py": f'HOST = "{tailnet}"\nB = "{public}"\n', "README.md": "at 192.168.1.20\n"})
        self.assertEqual(sorted(o.split(": machine")[0] for o in out), ["README.md:1", "backend/x.py:1", "backend/x.py:2"])

    def test_private_addresses_are_fine_in_tests_only(self):
        self.assertEqual(self.run_on({"collector-go/a_test.go": 'dial("10.0.0.1")\n',
                                      "web/lib/__tests__/a.test.ts": "'x-forwarded-for': '10.0.0.1'\n"}), [])
        self.assertEqual(len(self.run_on({"collector-go/a.go": 'dial("10.0.0.1")\n'})), 1)
        cgnat = ".".join(["100", "64", "0", "1"])   # the tailnet range
        self.assertEqual(len(self.run_on({"collector-go/a_test.go": f'dial("{cgnat}")\n'})), 1)

    def test_versions_and_opt_out(self):
        self.assertEqual(self.run_on({"a.md": "version 1.2.3.4.5 and v10.300.1.2\n",
                                      "b.py": 'DNS = "1.1.1.1"  # ip-ok: public resolver, the documented default\n'}), [])

    def test_tailnet_host_names_fail_everywhere(self):
        host = "node-1.tail0abc." + "ts.net"
        out = self.run_on({"docs/x.md": f"see https://{host}/\n", "web/a.test.ts": f"'{host}'\n"})
        self.assertEqual(len(out), 2)


class TlsVerify(unittest.TestCase):
    def check(self, text, name="backend/x.py"):
        return cc.check_tls_verify(Path(name), text)

    def test_turning_verification_off_fails(self):
        for name, text in (("backend/x.py", "requests.get(u, verify=False)"),
                           ("backend/x.py", "ctx.verify_mode = ssl.CERT_NONE"),
                           ("backend/x.py", "ctx = ssl._create_unverified_context()"),
                           ("collector-go/r.go", "cfg := &tls.Config{InsecureSkipVerify: true}"),
                           ("web/lib/x.ts", "const ssl = { rejectUnauthorized: false };"),
                           ("web/lib/x.ts", "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';")):
            self.assertEqual(len(self.check(text + "\n", name)), 1, text)

    def test_verifying_and_explained_exceptions_pass(self):
        self.assertEqual(self.check("ctx = ssl.create_default_context(cafile=CA)\n"), [])
        self.assertEqual(self.check("x = { rejectUnauthorized: true }\n", "web/a.ts"), [])
        self.assertEqual(self.check("x = { rejectUnauthorized: false }; // tls-ok: libpq require\n", "web/a.ts"), [])
        self.assertEqual(self.check("# never pass verify=False here\n"), [])


class Repository(unittest.TestCase):
    def test_this_repository_passes(self):
        root = Path(__file__).resolve().parent.parent
        self.assertEqual(cc.run(root), [])


if __name__ == "__main__":
    unittest.main()
