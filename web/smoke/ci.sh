#!/usr/bin/env bash
# shellcheck disable=SC2016  # the scripts passed to web() expand inside the container, not here
# Smoke test of the web's production build (web/smoke/README.md), everything in throwaway containers on one Docker
# network: TimescaleDB with two migrated databases (one seeded with synthetic data by web/smoke/seed.ts, one empty),
# RabbitMQ with the live stream's exchanges, and the build started three times (seeded, seeded with ENABLE_REDESIGN,
# empty) and crawled by web/smoke/run.mjs. Throwaway passwords only (db/dev-users.sql). Run from anywhere:
#
#   web/smoke/ci.sh                      # results, server logs and the seed in ./smoke-out (SMOKE_OUT to change)
#
# Used by .github/workflows/smoke.yml. Writes node_modules and .next in web/ (owned by the caller afterwards).
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO=$PWD

ID=${SMOKE_ID:-websmoke-$$}
OUT=${SMOKE_OUT:-$REPO/smoke-out}
PG_IMAGE=timescale/timescaledb:2.30.2-pg18
MQ_IMAGE=rabbitmq:3-management@sha256:e582c0bc7766f3342496d8485efb5a1df782b5ce3886ad017e2eaae442311f69
DBMATE_IMAGE=ghcr.io/amacneil/dbmate:2.37.0
NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

cleanup() {
  docker rm -fv "$ID-pg" "$ID-mq" "$ID-web" >/dev/null 2>&1 || true
  docker network rm "$ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT
mkdir -p "$OUT"

docker network create "$ID" >/dev/null
docker run -d --name "$ID-pg" --network "$ID" --network-alias pg \
  -e POSTGRES_USER=stratum -e POSTGRES_PASSWORD=stratum -e POSTGRES_DB=stratum \
  "$PG_IMAGE" -c timescaledb.enable_chunk_skipping=on >/dev/null
docker run -d --name "$ID-mq" --network "$ID" --network-alias rabbitmq \
  -e RABBITMQ_DEFAULT_USER=mquser -e RABBITMQ_DEFAULT_PASS=mqpassword "$MQ_IMAGE" >/dev/null

# The web container runs everything node: dependencies, the seed, the build, Chromium and the crawl. Root inside (the
# browser's system packages need apt); the files it writes are handed back to the caller at the end.
web() {
  docker run --rm --name "$ID-web" --network "$ID" --ipc=host -v "$REPO/web:/web" -v "$OUT:/out" -w /web \
    -e PG_HOST=pg -e PG_USER=web -e PG_PASSWORD=web -e RABBITMQ_HOST=rabbitmq -e ENABLE_HISTORICAL_DATA=true \
    -e NEXT_TELEMETRY_DISABLED=1 -e OWNER="$(id -u):$(id -g)" "$NODE_IMAGE" bash -ec "$1"
}

echo "::group::dependencies, build"
web 'trap "chown -R $OWNER node_modules .next 2>/dev/null || true" EXIT
     npm ci --no-audit --no-fund
     npm run build'
echo "::endgroup::"

echo "::group::databases"
for _ in $(seq 60); do docker exec "$ID-pg" pg_isready -U stratum -d stratum >/dev/null 2>&1 && break; sleep 1; done
docker exec "$ID-pg" psql -U stratum -d stratum -qc 'CREATE DATABASE empty'
for db in stratum empty; do
  docker run --rm --network "$ID" -v "$REPO/db:/db:ro" -e DATABASE_URL="postgres://stratum:stratum@pg:5432/$db?sslmode=disable" \
    -e DBMATE_NO_DUMP_SCHEMA=true "$DBMATE_IMAGE" --wait up >/dev/null
  docker exec -i -e PGOPTIONS=-cclient_min_messages=warning "$ID-pg" psql -U stratum -d "$db" -v ON_ERROR_STOP=1 -q < db/dev-users.sql
done
# Seeded last, just before the servers start: the seed is anchored to the time it is generated.
web 'npx tsx smoke/seed.ts > /out/seed.sql'
docker exec -i "$ID-pg" psql -U stratum -d stratum -v ON_ERROR_STOP=1 -q < "$OUT/seed.sql" >/dev/null
tail -n 1 "$OUT/seed.sql"
for _ in $(seq 60); do docker exec "$ID-mq" rabbitmq-diagnostics -q ping >/dev/null 2>&1 && break; sleep 1; done
for exchange in mining_notify_exchange blocks; do   # declared by the collectors and the backend, both fanout
  docker exec "$ID-mq" rabbitmqadmin -u mquser -p mqpassword declare exchange name="$exchange" type=fanout durable=true >/dev/null
done
echo "::endgroup::"

# Three servers from the one build; each crawl's result in $OUT/smoke-<name>.json, its server's log beside it.
web 'trap "chown -R $OWNER /out .next 2>/dev/null || true" EXIT
     echo "::group::Chromium (this container: its system packages too)"
     npx playwright install --with-deps --only-shell chromium >/dev/null
     echo "::endgroup::"
     start() { (PORT=$1; shift; env "$@" npx next start -p "$PORT" -H 127.0.0.1 > "/out/server-$NAME.log" 2>&1 &); }
     NAME=seeded start 3000
     NAME=redesign start 3001 ENABLE_REDESIGN=true
     NAME=empty start 3002 PG_DATABASE=empty
     for port in 3000 3001 3002; do
       for _ in $(seq 60); do node -e "fetch(\"http://127.0.0.1:$port/\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" && break; sleep 1; done
     done
     rc=0
     for run in seeded:3000 redesign:3001 empty:3002; do
       echo "::group::smoke: ${run%%:*}"
       node smoke/run.mjs --base-url "http://127.0.0.1:${run##*:}" --out "/out/smoke-${run%%:*}.json" || rc=1
       echo "::endgroup::"
     done
     exit $rc'
