#!/usr/bin/env python3
"""Every environment variable the services read is documented in .env.example (CLAUDE.md "Defaults preserve
existing behavior"). Variables read before this check existed are grandfathered below; document one and remove it
from the list. Run from the repo root: python3 scripts/check_env_documented.py"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
READS = [
    ("backend", "*.py", r"os\.(?:environ\.get|getenv)\(\s*['\"]([A-Z0-9_]{3,})|os\.environ\[['\"]([A-Z0-9_]{3,})"),
    ("collector-go", "*.go", r"os\.(?:Getenv|LookupEnv)\(\"([A-Z0-9_]{3,})"),
    ("mempool-recorder", "*.go", r"os\.(?:Getenv|LookupEnv)\(\"([A-Z0-9_]{3,})"),
    ("web", "*.ts", r"process\.env\.([A-Z0-9_]{3,})"),
    ("web", "*.tsx", r"process\.env\.([A-Z0-9_]{3,})"),
]
SKIP = re.compile(r"(^|/)(node_modules|\.next|tests?|__tests__|perf)(/|$)|_test\.go$|\.test\.tsx?$")
GRANDFATHERED = {
    "BITCOIN_RPC_TIMEOUT",
    "COLLECTOR_NODE",
    "COLLECTOR_SOURCE_KIND",
    "ENABLE_HISTORICAL_DATA",
    "HEADER_FILL_MAX_BLOCKS",
    "LOCAL_POOL_FILE",
    "NEXT_PUBLIC_STREAM_ENDPOINT",
    "NODE_ENV",
    "PG_DATABASE",
    "PG_HOST",
    "PG_PASSWORD",
    "PG_PORT",
    "PG_SSLMODE",
    "PG_SSLROOTCERT",
    "PG_USER",
    "POOL_BLACKLIST",
    "POOL_LIST_URL",
    "POOL_OWN_TEMPLATE_CREATORS",
    "POOL_UPDATE_INTERVAL",
    "RABBITMQ_CONNECTION_TIMEOUT",
    "RABBITMQ_EXCHANGE",
    "RABBITMQ_EXCHANGES",
    "RABBITMQ_HEARTBEAT",
    "RABBITMQ_HOST",
    "RABBITMQ_MAX_RETRIES",
    "RABBITMQ_PASSWORD",
    "RABBITMQ_PORT",
    "RABBITMQ_RETRY_DELAY",
    "RABBITMQ_SOCKET_TIMEOUT",
    "RABBITMQ_USERNAME",
    "STALE_BLOCKS_ENABLED",
    "STALE_POLL_INTERVAL_S",
    "STREAM_ENDPOINT",
}


def main() -> int:
    documented = set(re.findall(r"\b([A-Z][A-Z0-9_]{2,})=", (ROOT / ".env.example").read_text()))
    read: dict[str, str] = {}
    for top, glob, pattern in READS:
        for path in (ROOT / top).rglob(glob):
            rel = path.relative_to(ROOT).as_posix()
            if SKIP.search(rel):
                continue
            for m in re.finditer(pattern, path.read_text(errors="replace")):
                read.setdefault(next(g for g in m.groups() if g), rel)
    missing = sorted(v for v in read if v not in documented and v not in GRANDFATHERED)
    stale = sorted(v for v in GRANDFATHERED if v in documented or v not in read)
    for v in missing:
        print(f"{read[v]}: {v} is read but not documented in .env.example (optional, default = previous behaviour)")
    for v in stale:
        print(f"scripts/check_env_documented.py: remove {v} from GRANDFATHERED (documented or no longer read)")
    return 1 if missing or stale else 0


if __name__ == "__main__":
    sys.exit(main())
