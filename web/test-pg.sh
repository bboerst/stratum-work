#!/usr/bin/env bash
# Run the web's Postgres-backed tests (web/lib/__tests__/pg*.test.ts) against a throwaway, migrated TimescaleDB as the
# least-privilege `web` role — matching .github/workflows/web-db.yml. Needs Docker.
#
#   web/test-pg.sh                                      # all pg*.test.ts (host vitest if installed, else --docker)
#   (cd web && npm run test:pg)                         # same via npm script
#   (cd web && npm run test:pg -- lib/__tests__/pgForks.test.ts)  # one suite
#   web/test-pg.sh --docker                             # run vitest inside the pinned node image (CI parity)
#   web/test-pg.sh --host                               # require local web/node_modules/.bin/vitest
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$SCRIPT_DIR/.." && pwd)

PG_IMAGE=timescale/timescaledb:2.30.2-pg18
DBMATE_IMAGE=ghcr.io/amacneil/dbmate:2.37.0
NODE_IMAGE=node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

MODE=auto
EXTRA_ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --docker) MODE=docker; shift ;;
    --host)   MODE=host; shift ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

if [ "$MODE" = auto ]; then
  if [ -x "$REPO/web/node_modules/.bin/vitest" ] && command -v node >/dev/null 2>&1; then
    MODE=host
  else
    MODE=docker
  fi
elif [ "$MODE" = host ]; then
  if [ ! -x "$REPO/web/node_modules/.bin/vitest" ]; then
    echo "error: --host requested but web/node_modules/.bin/vitest is missing (run \`cd web && npm ci\` or pass --docker)" >&2
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "error: --host requested but \`node\` is not on PATH (pass --docker instead)" >&2
    exit 1
  fi
fi

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "error: Docker is required to run Postgres-backed web tests (ensure the Docker daemon is running and accessible)" >&2
  exit 1
fi

# Determine vitest target arguments: default to lib/__tests__/pg unless the caller supplied a file/filter target.
# Also track -t / --testNamePattern so Vitest's name-filter skips are allowed while still enforcing passed > 0.
has_target=0
has_name_filter=0
skip_next=0
for arg in "${EXTRA_ARGS[@]}"; do
  if [ "$skip_next" = 1 ]; then
    skip_next=0
    continue
  fi
  case "$arg" in
    -t|--testNamePattern)
      has_name_filter=1
      skip_next=1
      ;;
    -t=*|--testNamePattern=*)
      has_name_filter=1
      ;;
    -r|--reporter|-c|--config|--root|--dir|--exclude|--pool|--maxWorkers|--maxConcurrency|--testTimeout|--hookTimeout|--bail|--retry|--shard|--outputFile|--project|--mode|--environment)
      skip_next=1
      ;;
    -*)
      ;;
    *)
      has_target=1
      ;;
  esac
done

if [ "${#EXTRA_ARGS[@]}" -eq 0 ]; then
  VITEST_ARGS=(lib/__tests__/pg)
elif [ "$has_target" = 1 ]; then
  VITEST_ARGS=("${EXTRA_ARGS[@]}")
else
  VITEST_ARGS=(lib/__tests__/pg "${EXTRA_ARGS[@]}")
fi

TMPDIR_RUN=$(mktemp -d "${TMPDIR:-/tmp}/pgtest-XXXXXX")
SUFFIX=$(basename "$TMPDIR_RUN" | sed 's/^pgtest-//' | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')
ID="pgtest-$$-${SUFFIX}"
NET="$ID"
PG="${ID}-pg"
WEB="${ID}-web"

cleanup() {
  docker rm -fv "$WEB" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$TMPDIR_RUN" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "== starting throwaway TimescaleDB ($PG_IMAGE) on network $NET (mode: $MODE)"
docker network create "$NET" >/dev/null

PG_RUN_ARGS=(
  -d --name "$PG" --network "$NET" --network-alias pg
  -e POSTGRES_USER=stratum -e POSTGRES_PASSWORD=stratum -e POSTGRES_DB=stratum
)
if [ "$MODE" = host ]; then
  PG_RUN_ARGS+=(-p 127.0.0.1::5432)
fi
docker run "${PG_RUN_ARGS[@]}" "$PG_IMAGE" -c timescaledb.enable_chunk_skipping=on >/dev/null

ready=0
for _ in $(seq 60); do
  if docker exec "$PG" pg_isready -U stratum -d stratum >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo "error: TimescaleDB ($PG) did not become ready within 60s" >&2
  docker logs "$PG" >&2 || true
  exit 1
fi

echo "== applying migrations ($DBMATE_IMAGE) and db/dev-users.sql"
docker run --rm --network "$NET" -v "$REPO/db:/db:ro" \
  -e DATABASE_URL="postgres://stratum:stratum@pg:5432/stratum?sslmode=disable" \
  -e DBMATE_NO_DUMP_SCHEMA=true \
  "$DBMATE_IMAGE" --wait up >/dev/null
docker exec -i -e PGOPTIONS=-cclient_min_messages=warning "$PG" \
  psql -U stratum -d stratum -v ON_ERROR_STOP=1 -q < "$REPO/db/dev-users.sql"

echo "== running vitest (${VITEST_ARGS[*]}) as least-privilege web role"
# Several pg*.test.ts suites hold Postgres advisory lock TIP_LOCK in beforeAll; serialize files so multi-core hosts
# don't queue behind TIP_LOCK past Vitest's 10s hookTimeout.
if [ "$MODE" = host ]; then
  PG_PORT=$(docker port "$PG" 5432/tcp | head -n1 | awk -F: '{print $NF}')
  if [ -z "$PG_PORT" ]; then
    echo "error: could not determine published host port for $PG" >&2
    exit 1
  fi
  JSON_OUT="$TMPDIR_RUN/pg-tests.json"
  (
    cd "$REPO/web"
    PG_TEST_HOST=127.0.0.1 \
    PG_TEST_PORT="$PG_PORT" \
    PG_TEST_DATABASE=stratum \
    PG_TEST_USER=web \
    PG_TEST_PASSWORD=web \
    PG_TEST_ADMIN_DSN="postgresql://stratum:stratum@127.0.0.1:${PG_PORT}/stratum" \
    REQUIRE_PG_TESTS=1 \
      ./node_modules/.bin/vitest run --no-file-parallelism "${VITEST_ARGS[@]}" \
        --reporter=verbose --reporter=json --outputFile="$JSON_OUT"
  )
  node -e '
    const r = require(process.argv[1]);
    const allowSkipped = process.argv[2] === "1";
    const skipped = r.numPendingTests + r.numTodoTests;
    console.log(`${r.numPassedTests} passed, ${r.numFailedTests} failed, ${skipped} skipped`);
    if ((!allowSkipped && skipped > 0) || r.numPassedTests === 0 || r.numFailedTests > 0) {
      const rule = allowSkipped ? ">0 passed and 0 failed" : ">0 passed, 0 failed, and 0 skipped";
      console.error(`error: expected ${rule}`);
      process.exit(1);
    }
  ' "$JSON_OUT" "$has_name_filter"
else
  # Copy web/ (excluding node_modules and .next) into the container writable layer so host node_modules is untouched.
  # shellcheck disable=SC2016
  docker run --rm --name "$WEB" --network "$NET" \
    -v "$REPO/web:/src/web:ro" -v "$REPO/db:/work/db:ro" \
    -e PG_TEST_HOST=pg -e PG_TEST_PORT=5432 -e PG_TEST_DATABASE=stratum \
    -e PG_TEST_USER=web -e PG_TEST_PASSWORD=web \
    -e PG_TEST_ADMIN_DSN="postgresql://stratum:stratum@pg:5432/stratum" \
    -e REQUIRE_PG_TESTS=1 \
    -e ALLOW_NAME_FILTER_SKIPS="$has_name_filter" \
    "$NODE_IMAGE" \
    sh -ec '
      mkdir -p /work/web
      tar -C /src/web --exclude=./node_modules --exclude=./.next -cf - . | tar -C /work/web -xf -
      cd /work/web
      npm ci --no-audit --no-fund
      npx vitest run --no-file-parallelism "$@" --reporter=verbose --reporter=json --outputFile=/tmp/pg-tests.json
      node -e "
        const r = require(\"/tmp/pg-tests.json\");
        const allowSkipped = process.env.ALLOW_NAME_FILTER_SKIPS === \"1\";
        const skipped = r.numPendingTests + r.numTodoTests;
        console.log(r.numPassedTests + \" passed, \" + r.numFailedTests + \" failed, \" + skipped + \" skipped\");
        if ((!allowSkipped && skipped > 0) || r.numPassedTests === 0 || r.numFailedTests > 0) {
          const rule = allowSkipped ? \">0 passed and 0 failed\" : \">0 passed, 0 failed, and 0 skipped\";
          console.error(\"error: expected \" + rule);
          process.exit(1);
        }
      "
    ' sh "${VITEST_ARGS[@]}"
fi
