"""FAIL_ON_SKIP=1 turns any skipped test into a failed run. CI sets it where the Postgres-backed tests are meant to
run (db.yml), since they skip silently without PG_TEST_*."""
import os


def pytest_sessionfinish(session, exitstatus):
    if not os.environ.get("FAIL_ON_SKIP") or exitstatus != 0:
        return
    reporter = session.config.pluginmanager.get_plugin("terminalreporter")
    skipped = reporter.stats.get("skipped", []) if reporter else []
    if skipped:
        reporter.write_line(f"FAIL_ON_SKIP: {len(skipped)} test(s) skipped", red=True)
        session.exitstatus = 1
