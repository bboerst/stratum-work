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


class Repository(unittest.TestCase):
    def test_this_repository_passes(self):
        root = Path(__file__).resolve().parent.parent
        self.assertEqual(cc.run(root), [])


if __name__ == "__main__":
    unittest.main()
