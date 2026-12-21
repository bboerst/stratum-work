#!/usr/bin/env python3
"""Repository conventions that used to live only in prose (CLAUDE.md), checked mechanically. Standard library only.

  templates-window  Every SELECT that reads `templates` bounds `received_at`, so TimescaleDB can skip chunks
                    (an unbounded read scans every chunk). Opt out for one
                    statement with a comment containing `unbounded-ok: <reason>`.
  settings-doc      Every environment variable the code reads is documented: named in .env.example,
                    docker-compose.yml or a Markdown file (CLAUDE.md "Defaults preserve existing behavior").
                    SETTINGS_BASELINE lists the ones that predate this check; it may only shrink.
  migrations        Every db/migrations file is named <14 digits>_<name>.sql and has one `-- migrate:up` followed by
                    one `-- migrate:down`, each with at least one statement (a working rollback); nothing is granted
                    to PUBLIC (services connect as their least-privilege role). With `--base <ref>`, existing
                    migration files in `<ref>` may not be modified or deleted (migrations are append-only once merged).
  pinned            Workflow actions are pinned to a commit SHA, and workflow container images and Dockerfile base
                    images to a digest (@sha256:), so a moved tag can't change what CI runs or what ships.
  machine-values    No machine-specific addresses in the repository: no IPv4 address outside loopback, 0.0.0.0 and
                    the documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24; private ranges are
                    fine in tests; CIDR ranges are fine anywhere), and no Tailscale (*.ts.net) host names.
                    Opt out for one line with `ip-ok: <reason>`.
  tls-verify        Application code never turns off TLS certificate verification (verify=False, CERT_NONE,
                    InsecureSkipVerify, rejectUnauthorized: false, ...). A deliberate exception (a user-chosen mode
                    with that meaning) says why on the same line with `tls-ok: <reason>`.

Usage: python3 tools/check_conventions.py [--base <git-ref>] [repo root]. Exits 1 and prints file:line for each finding.
"""
from __future__ import annotations

import argparse
import ipaddress
import re
import subprocess
import sys
from pathlib import Path

SKIP_DIRS = {"node_modules", ".next", ".git", "tests", "__tests__", "testdata", "perf"}   # at any depth
SKIP_TOP = {"db", "docs"}   # SQL fixtures and design notes, not application code
CODE_SUFFIXES = {".py", ".ts", ".tsx", ".go", ".mjs", ".js"}

# Settings read by the code before settings-doc existed and documented nowhere. Document one (or stop reading it)
# and delete it here; the check fails on stale entries so this list only shrinks.
SETTINGS_BASELINE = {
    "BITCOIN_RPC_TIMEOUT", "HEADER_FILL_MAX_BLOCKS", "LOCAL_POOL_FILE", "NEXT_PUBLIC_STREAM_ENDPOINT", "NODE_ENV",
    "POOL_LIST_URL", "POOL_UPDATE_INTERVAL", "RABBITMQ_CONNECTION_TIMEOUT", "RABBITMQ_EXCHANGES",
    "RABBITMQ_HEARTBEAT", "RABBITMQ_MAX_RETRIES", "RABBITMQ_RETRY_DELAY", "RABBITMQ_SOCKET_TIMEOUT",
    "STREAM_ENDPOINT",
}

ENV_READS = [re.compile(p) for p in (
    r"os\.environ\.get\(\s*[\"']([A-Z][A-Z0-9_]+)[\"']",
    r"os\.environ\[\s*[\"']([A-Z][A-Z0-9_]+)[\"']",
    r"os\.getenv\(\s*[\"']([A-Z][A-Z0-9_]+)[\"']",
    r"process\.env\.([A-Z][A-Z0-9_]+)",
    r"process\.env\[\s*[\"']([A-Z][A-Z0-9_]+)[\"']",
    r"os\.(?:Getenv|LookupEnv)\(\s*\"([A-Z][A-Z0-9_]+)\"",
    r"\b_?env\(\s*[\"']([A-Z][A-Z0-9_]+)[\"']",
)]

TEMPLATES_READ = re.compile(r"\b(?:FROM|JOIN)\s+templates\b", re.IGNORECASE)
# Where a SQL statement embedded in code starts and ends: a string delimiter or a semicolon.
STATEMENT_EDGE = re.compile(r'`|"""|\'\'\'|;')
COMMENT_LINE = re.compile(r"^\s*(//|#|\*|/\*)")


def code_files(root: Path):
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root)
        if p.suffix not in CODE_SUFFIXES or SKIP_DIRS.intersection(rel.parts[:-1]) or rel.parts[0] in SKIP_TOP:
            continue
        if not p.is_file():
            continue
        if p.name.endswith(("_test.go", ".test.ts", ".test.tsx")) or p.name.startswith("test_"):
            continue
        yield p


def line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


def statement_around(text: str, start: int, end: int) -> str:
    before = [m.end() for m in STATEMENT_EDGE.finditer(text, 0, start)]
    after = STATEMENT_EDGE.search(text, end)
    return text[before[-1] if before else 0: after.start() if after else len(text)]


def check_templates_window(path: Path, text: str) -> list[str]:
    out = []
    for m in TEMPLATES_READ.finditer(text):
        line_start = text.rfind("\n", 0, m.start()) + 1
        if COMMENT_LINE.match(text[line_start:m.start()]):
            continue
        stmt = statement_around(text, m.start(), m.end())
        if not re.search(r"\bSELECT\b", stmt, re.IGNORECASE) or "received_at" in stmt or "unbounded-ok:" in stmt:
            continue
        out.append(f"{path}:{line_of(text, m.start())}: templates-window: this read of `templates` doesn't bound "
                   "received_at (pass height_window()'s result), or say why with `unbounded-ok: <reason>`")
    return out


def documented_names(root: Path) -> str:
    docs = [root / ".env.example", root / "docker-compose.yml"]
    docs += [p for p in root.rglob("*.md") if not {"node_modules", ".next", ".git"}.intersection(p.parts)]
    return "\n".join(p.read_text(errors="ignore") for p in docs if p.is_file())


def check_settings_doc(root: Path, files: list[Path]) -> list[str]:
    docs = documented_names(root)
    first_use: dict[str, str] = {}
    for p in files:
        text = p.read_text(errors="ignore")
        for rx in ENV_READS:
            for m in rx.finditer(text):
                first_use.setdefault(m.group(1), f"{p.relative_to(root)}:{line_of(text, m.start())}")
    out = []
    for name, where in sorted(first_use.items()):
        documented = re.search(rf"\b{name}\b", docs) is not None
        if not documented and name not in SETTINGS_BASELINE:
            out.append(f"{where}: settings-doc: {name} is read here but documented nowhere; add it to .env.example "
                       "(commented, with its default) or the component's README")
    for name in sorted(SETTINGS_BASELINE):
        if name not in first_use:
            out.append(f"tools/check_conventions.py: settings-doc: {name} is no longer read; remove it from "
                       "SETTINGS_BASELINE")
        elif re.search(rf"\b{name}\b", docs):
            out.append(f"tools/check_conventions.py: settings-doc: {name} is documented now; remove it from "
                       "SETTINGS_BASELINE")
    return out


MIGRATION_NAME = re.compile(r"^\d{14}_[a-z0-9_]+\.sql$")
MIGRATE_MARKER = re.compile(r"^-- migrate:(up|down)\b", re.MULTILINE)
GRANT_PUBLIC = re.compile(r"\bGRANT\b[^;]*?\bTO\s+(?:[\w\"]+\s*,\s*)*PUBLIC\b", re.IGNORECASE)


def sql_statements(section: str) -> bool:
    """True if the section holds anything besides blank lines and -- comments."""
    return any(line.strip() and not line.strip().startswith("--") for line in section.splitlines())


def check_migrations(root: Path) -> list[str]:
    out = []
    for p in sorted((root / "db" / "migrations").glob("*")):
        rel = p.relative_to(root)
        if not MIGRATION_NAME.match(p.name):
            out.append(f"{rel}:1: migrations: name a migration <YYYYMMDDhhmmss>_<snake_case>.sql (dbmate runs .sql only)")
            continue
        text = p.read_text(errors="ignore")
        markers = list(MIGRATE_MARKER.finditer(text))
        if [m.group(1) for m in markers] != ["up", "down"]:
            out.append(f"{rel}:1: migrations: needs exactly one `-- migrate:up` followed by one `-- migrate:down`")
            continue
        up, down = text[markers[0].end():markers[1].start()], text[markers[1].end():]
        if not sql_statements(up):
            out.append(f"{rel}:{line_of(text, markers[0].start())}: migrations: `-- migrate:up` has no statement")
        if not sql_statements(down):
            out.append(f"{rel}:{line_of(text, markers[1].start())}: migrations: `-- migrate:down` is empty; write the "
                       "statements that undo the up section (db/test-migrations.sh runs up, down, up)")
        for m in GRANT_PUBLIC.finditer(text):
            out.append(f"{rel}:{line_of(text, m.start())}: migrations: grants to PUBLIC; grant to the service's role "
                       "(stratum_web, stratum_backend, ...) instead")
    return out


def check_migrations_append_only(root: Path, base_ref: str | None) -> list[str]:
    """Fail if any existing migration in base_ref was modified or deleted (migrations are append-only once merged)."""
    if not base_ref:
        return []
    res = subprocess.run(
        ["git", "-C", str(root), "diff", "--name-status", "--no-renames", base_ref, "--", "db/migrations"],
        capture_output=True, text=True, timeout=30,
    )
    if res.returncode != 0:
        err = (res.stderr or res.stdout).strip()
        return [f"db/migrations:1: migrations-append-only: git diff against {base_ref!r} failed: {err}"]
    out = []
    for line in res.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t", 1)
        if len(parts) != 2:
            continue
        status, rel = parts[0].strip(), parts[1].strip()
        if not rel.endswith(".sql"):
            continue
        if status.startswith(("M", "D")):
            verb = "deleted" if status.startswith("D") else "modified"
            out.append(f"{rel}:1: migrations-append-only: existing migration was {verb} relative to {base_ref}; "
                       "migrations are append-only once merged — add a new migration file instead")
    return out


USES = re.compile(r"^\s*(?:-\s+)?uses:\s*[\"']?([^\s\"'#]+)", re.MULTILINE)
IMAGE = re.compile(r"^\s*(?:-\s+)?image:\s*[\"']?([^\s\"'#]+)", re.MULTILINE)
FROM = re.compile(r"^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?", re.MULTILINE | re.IGNORECASE)
DIGEST = re.compile(r"@sha256:[0-9a-f]{64}\b")


def check_pinned(root: Path) -> list[str]:
    out = []
    gh = root / ".github"
    workflows = sorted(gh.glob("workflows/*.y*ml")) + sorted(gh.glob("actions/**/action.y*ml")) if gh.is_dir() else []
    for p in workflows:
        rel, text = p.relative_to(root), p.read_text(errors="ignore")
        for m in USES.finditer(text):
            ref = m.group(1)
            if ref.startswith("./") or (ref.startswith("docker://") and DIGEST.search(ref)):
                continue
            if not re.search(r"@[0-9a-f]{40}$", ref):
                out.append(f"{rel}:{line_of(text, m.start(1))}: pinned: `{ref}` isn't pinned to a commit; use "
                           "<action>@<40-hex sha> # <tag>")
        for m in IMAGE.finditer(text):
            ref = m.group(1)
            if "${{" not in ref and not DIGEST.search(ref):
                out.append(f"{rel}:{line_of(text, m.start(1))}: pinned: image `{ref}` has no digest; use "
                           "<image>:<tag>@sha256:<digest>")
    for p in sorted(root.rglob("Dockerfile*")):
        rel = p.relative_to(root)
        if {"node_modules", ".next", ".git"}.intersection(rel.parts) or not p.is_file():
            continue
        text, stages = p.read_text(errors="ignore"), set()
        for m in FROM.finditer(text):
            ref = m.group(1)
            if ref.lower() != "scratch" and ref.lower() not in stages and not DIGEST.search(ref):
                out.append(f"{rel}:{line_of(text, m.start(1))}: pinned: base image `{ref}` has no digest; use "
                           "<image>:<tag>@sha256:<digest>")
            if m.group(2):
                stages.add(m.group(2).lower())
    return out


TEST_NAME = re.compile(r"(_test\.go|\.test\.tsx?|\.spec\.tsx?)$|^test_.*\.py$")
TEST_DIRS = {"tests", "__tests__", "testdata"}
TEXT_SKIP_DIRS = {"node_modules", ".next", ".git"}
IPV4 = re.compile(r"(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3})(?![\w.]|/\d)")
TS_NET = re.compile(r"\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b")
IP_ALWAYS_OK = [ipaddress.ip_network(n) for n in
                ("127.0.0.0/8", "0.0.0.0/32", "255.255.255.255/32",
                 "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")]   # loopback, any, RFC 5737 documentation
IP_TEST_OK = [ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]


def tracked_files(root: Path) -> list[Path]:
    """The files git tracks (local clones hold gitignored .env files with real values); every file when git or the
    .git directory isn't there, as in CI's checkout."""
    try:
        out = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, check=True, timeout=30)
        return [root / n for n in out.stdout.decode().split("\0") if n]
    except (OSError, subprocess.SubprocessError):
        return [p for p in sorted(root.rglob("*"))
                if p.is_file() and not TEXT_SKIP_DIRS.intersection(p.relative_to(root).parts)]


def is_test(rel: Path) -> bool:
    return bool(TEST_NAME.search(rel.name)) or bool(TEST_DIRS.intersection(rel.parts[:-1]))


def check_machine_values(root: Path) -> list[str]:
    out = []
    for p in tracked_files(root):
        if not p.is_file():
            continue
        data = p.read_bytes()
        if b"\0" in data[:8192]:
            continue   # binary
        rel, text = p.relative_to(root), data.decode(errors="ignore")
        allowed = IP_ALWAYS_OK + (IP_TEST_OK if is_test(rel) else [])
        for i, line in enumerate(text.splitlines(), 1):
            if "ip-ok:" in line:
                continue
            for m in IPV4.finditer(line):
                try:
                    ip = ipaddress.ip_address(m.group(1))
                except ValueError:
                    continue   # not an address (an octet above 255): a version string or similar
                if not any(ip in n for n in allowed):
                    out.append(f"{rel}:{i}: machine-values: {ip} is a machine-specific address; use a documentation "
                               "address (192.0.2.x, 198.51.100.x, 203.0.113.x) or a placeholder")
            for m in TS_NET.finditer(line):
                out.append(f"{rel}:{i}: machine-values: `{m.group(0)}` is a tailnet host name; keep it out of the "
                           "repository")
    return out


TLS_OFF = re.compile(r"verify\s*=\s*False|\bCERT_NONE\b|check_hostname\s*=\s*False|_create_unverified_context"
                     r"|InsecureSkipVerify\s*:\s*true|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED")


def check_tls_verify(path: Path, text: str) -> list[str]:
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        if COMMENT_LINE.match(line) or "tls-ok:" in line:
            continue
        for m in TLS_OFF.finditer(line):
            out.append(f"{path}:{i}: tls-verify: `{m.group(0)}` turns off certificate verification; verify against a "
                       "CA file instead (e.g. BITCOIN_RPC_CA_FILE), or say why with `tls-ok: <reason>`")
    return out


def run(root: Path, base_ref: str | None = None) -> list[str]:
    files = list(code_files(root))
    findings = []
    for p in files:
        text = p.read_text(errors="ignore")
        findings += check_templates_window(p.relative_to(root), text)
        if p.resolve() != Path(__file__).resolve():   # this file names the patterns it looks for
            findings += check_tls_verify(p.relative_to(root), text)
    findings += check_settings_doc(root, files)
    findings += check_migrations(root)
    findings += check_migrations_append_only(root, base_ref)
    findings += check_pinned(root)
    findings += check_machine_values(root)
    return findings


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="Check repository conventions mechanically.")
    ap.add_argument("--base", default=None, help="git ref to diff db/migrations against (append-only check)")
    ap.add_argument("root", nargs="?", default=str(Path(__file__).resolve().parent.parent), help="repository root")
    args = ap.parse_args(argv[1:])
    findings = run(Path(args.root), base_ref=args.base)
    for f in findings:
        print(f)
    print(f"{len(findings)} finding(s)" if findings else "conventions: ok")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
