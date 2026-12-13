#!/usr/bin/env python3
"""Repository conventions that used to live only in prose (CLAUDE.md), checked mechanically. Standard library only.

  templates-window  Every SELECT that reads `templates` bounds `received_at`, so TimescaleDB can skip chunks
                    (an unbounded read scans every chunk). Opt out for one
                    statement with a comment containing `unbounded-ok: <reason>`.
  settings-doc      Every environment variable the code reads is documented: named in .env.example,
                    docker-compose.yml or a Markdown file (CLAUDE.md "Defaults preserve existing behavior").
                    SETTINGS_BASELINE lists the ones that predate this check; it may only shrink.

Usage: python3 tools/check_conventions.py [repo root]. Exits 1 and prints file:line for each finding.
"""
from __future__ import annotations

import re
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


def run(root: Path) -> list[str]:
    files = list(code_files(root))
    findings = []
    for p in files:
        findings += check_templates_window(p.relative_to(root), p.read_text(errors="ignore"))
    findings += check_settings_doc(root, files)
    return findings


def main(argv: list[str]) -> int:
    root = Path(argv[1] if len(argv) > 1 else Path(__file__).resolve().parent.parent)
    findings = run(root)
    for f in findings:
        print(f)
    print(f"{len(findings)} finding(s)" if findings else "conventions: ok")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
