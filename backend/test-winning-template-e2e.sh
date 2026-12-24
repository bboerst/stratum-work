#!/usr/bin/env bash
# Winning template end to end on regtest (#373, split from #235):
#   1. A regtest bitcoind node mines mature P2WSH(OP_TRUE) coinbases and broadcasts real SegWit
#      transactions into its mempool.
#   2. Real `getblocktemplate '{"rules":["segwit"]}'` snapshots are turned into Stratum v1 templates
#      (coinbase1, coinbase2, extranonce1, extranonce2_length, merkle_branches, prev_hash) and
#      inserted into a migrated TimescaleDB as the least-privilege `collector` role — alongside
#      negative cases (wrong coinbase / sharer, layout-only, wrong extranonce layout, mutated 4th tx
#      partial match, mutated 1st tx non-match, wrong parent, wrong height).
#   3. The winning template is mined to real PoW using a different miner extranonce1 + extranonce2
#      and a real SegWit coinbase witness, then submitted via `submitblock`. A competing 3-tx block
#      from a second `getblocktemplate` on the same parent is also mined and submitted as a stale
#      fork (`valid-headers`), followed by an empty block at the next height.
#   4. The real backend (`backend/main.py`) ingests the active blocks (ZMQ + getblock) and the
#      competing stale block (`stale_blocks.py`) as the least-privilege `backend` role, stripping
#      witness bytes and verifying merkle branches via `backend/coinbase.py`.
#   5. As the least-privilege `web` role, `block_template_matches()`, `stale_block_template_matches()`
#      and the web SQL read joins are verified for exact positive matches, strict active/stale
#      isolation, negative non-matches, and empty-block handling. With `--with-web`, the real
#      `/api/block-template-matches` route handler is also run against the regtest database.
#
# Needs Docker and Python 3 (stdlib only). Everything runs in throwaway containers on a private network.
#
#   backend/test-winning-template-e2e.sh              # bitcoind + TimescaleDB + backend + SQL checks
#   backend/test-winning-template-e2e.sh --with-web   # also runs web/app/api/block-template-matches/route.ts
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

WITH_WEB=0
for arg in "$@"; do
  case "$arg" in
    --with-web) WITH_WEB=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

IMAGE_PG=timescale/timescaledb:2.30.2-pg18
IMAGE_BTC=bitcoin/bitcoin:32.1
IMAGE_PY=python:3.13-slim
IMAGE_NODE=node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
DBMATE=ghcr.io/amacneil/dbmate:2.37.0
HELPER=backend/tests/regtest_winning_template.py
# P2WSH(OP_TRUE): anyone-can-spend SegWit v0 descriptor (sha256(0x51))
P2WSH_DESC="raw($(python3 -c 'import sys; sys.path.insert(0,"backend/tests"); from regtest_winning_template import P2WSH_OP_TRUE_SPK; print(P2WSH_OP_TRUE_SPK.hex())'))"

NET=win-e2e-$$; PG=win-pg-$$; BTC=win-btc-$$; BE=win-backend-$$
TMPDIR=$(mktemp -d)
ok=0; bad=0
check() { local d=$1; shift; if "$@" >/dev/null 2>&1; then echo "  PASS  $d"; ok=$((ok+1)); else echo "  FAIL  $d"; bad=$((bad+1)); fi; }
retry() { local n=$1; shift; for _ in $(seq "$n"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
cleanup() { docker rm -fv "$BE" "$BTC" "$PG" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1; rm -rf "$TMPDIR"; }
trap cleanup EXIT

cli() { docker exec "$BTC" bitcoin-cli -regtest -rpcuser=test -rpcpassword=test "$@"; }
sql_as() { local u=$1; shift; docker exec "$PG" psql -h localhost -U "$u" -d postgres -v ON_ERROR_STOP=1 -At -c "$1"; }
sql() { sql_as postgres "$1"; }
sql_is() { [ "$(sql_as "$1" "$2")" = "$3" ]; }
jfield() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

cat > "$TMPDIR/pools.json" <<'EOF'
[
  {"id": 1, "name": "RegtestWinner", "slug": "regtest-winner", "link": "", "tags": ["/regtest-winner/"], "addresses": []},
  {"id": 2, "name": "RegtestStalePool", "slug": "regtest-stale", "link": "", "tags": ["/regtest-stale/"], "addresses": []}
]
EOF

docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=test "$IMAGE_PG" -c timescaledb.enable_chunk_skipping=on >/dev/null
docker run -d --name "$BTC" --network "$NET" "$IMAGE_BTC" bitcoind -regtest -server -listen -rpcbind=0.0.0.0 \
  -rpcallowip=0.0.0.0/0 -rpcuser=test -rpcpassword=test -zmqpubhashblock=tcp://0.0.0.0:28332 -printtoconsole=0 >/dev/null
for _ in $(seq 60); do docker exec "$PG" pg_isready -h localhost -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker run --rm --network "$NET" -v "$PWD/db:/db:ro" -e DBMATE_NO_DUMP_SCHEMA=true \
  -e DATABASE_URL="postgres://postgres:test@$PG:5432/postgres?sslmode=disable" "$DBMATE" --wait up >/dev/null
docker exec -i "$PG" psql -h localhost -U postgres -v ON_ERROR_STOP=1 -q < db/dev-users.sql
for _ in $(seq 30); do cli getblockcount >/dev/null 2>&1 && break; sleep 1; done

echo "== 1. mature chain (106 blocks) + backend startup"
cli generatetodescriptor 106 "$P2WSH_DESC" >/dev/null
check "regtest chain at height 106" test "$(cli getblockcount)" = 106
H105_HASH=$(cli getblockhash 105)
H106_HASH=$(cli getblockhash 106)

docker run -d --name "$BE" --network "$NET" \
  -v "$PWD/backend:/src:ro" -v "$TMPDIR:/pools:ro" \
  -e PG_HOST="$PG" -e PG_DATABASE=postgres -e PG_USER=backend -e PG_PASSWORD=backend -e PG_SSLMODE=disable \
  -e BITCOIN_RPC_HOST="$BTC" -e BITCOIN_RPC_PORT=18443 -e BITCOIN_RPC_USER=test -e BITCOIN_RPC_PASSWORD=test \
  -e BITCOIN_ZMQ_BLOCK="tcp://$BTC:28332" -e MIN_BLOCK_HEIGHT=105 -e STALE_BLOCKS_ENABLED=true -e STALE_POLL_INTERVAL_S=2 \
  -e RABBITMQ_HOST=127.0.0.1 -e RABBITMQ_MAX_RETRIES=1 -e RABBITMQ_RETRY_DELAY=0 \
  -e POOL_LIST_URL=http://127.0.0.1:18080/pools.json -e LOCAL_POOL_FILE=/pools/pools.json \
  "$IMAGE_PY" sh -c '
    cp -r /src /app && cd /app
    pip install -q --root-user-action=ignore -r requirements.txt 2>/dev/null
    python -m http.server 18080 --bind 127.0.0.1 --directory /pools >/dev/null 2>&1 &
    exec python -u main.py
  ' >/dev/null
check "backend synced initial blocks 105..106 with coinbase facts" \
  retry 180 sql_is web "SELECT count(*) FROM blocks_best WHERE height IN (105, 106) AND merkle_branches IS NOT NULL AND coinbase_tx IS NOT NULL" 2

echo "== 2. SegWit mempool transactions + real getblocktemplate snapshots at height 107"
send_spend() {
  local h=$1 fee=$2 cb_txid raw
  cb_txid=$(cli getblock "$(cli getblockhash "$h")" 1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["tx"][0])')
  raw=$(python3 "$HELPER" spend-tx "$cb_txid" 0 $((5000000000 - fee)))
  cli sendrawtransaction "$raw" >/dev/null
}
send_spend 1 50000
send_spend 2 40000
send_spend 3 30000
check "3 SegWit transactions in mempool (for competing stale block template)" \
  test "$(cli getmempoolinfo | python3 -c 'import json,sys; print(json.load(sys.stdin)["size"])')" = 3
cli getblocktemplate '{"rules":["segwit"]}' > "$TMPDIR/gbt_stale.json"

send_spend 4 20000
check "4 SegWit transactions in mempool (for active winning block template)" \
  test "$(cli getmempoolinfo | python3 -c 'import json,sys; print(json.load(sys.stdin)["size"])')" = 4
# Bitcoin Core caches getblocktemplate for 5 seconds on the same tip; advance mocktime by 6 s so GBT rebuilds immediately
cli setmocktime $(( $(jfield "$TMPDIR/gbt_stale.json" curtime) + 6 )) >/dev/null
cli getblocktemplate '{"rules":["segwit"]}' > "$TMPDIR/gbt_win.json"

python3 "$HELPER" make-template --pool-tag "/regtest-winner/" --en1-len 4 --en2-len 8 < "$TMPDIR/gbt_win.json" > "$TMPDIR/tpl_win.json"
python3 "$HELPER" make-template --pool-tag "/regtest-sharer/" --en1-len 2 --en2-len 8 --alt-payout < "$TMPDIR/gbt_win.json" > "$TMPDIR/tpl_sharer.json"
python3 "$HELPER" make-template --pool-tag "/regtest-layout/" --en1-len 4 --en2-len 8 < "$TMPDIR/gbt_win.json" > "$TMPDIR/tpl_layout.json"
python3 "$HELPER" make-template --pool-tag "/regtest-stale/"  --en1-len 4 --en2-len 8 < "$TMPDIR/gbt_stale.json" > "$TMPDIR/tpl_stale.json"
MB_PARTIAL=$(python3 "$HELPER" mutate-branches --tx-index 3 < "$TMPDIR/gbt_win.json")
MB_MUT_FIRST=$(python3 "$HELPER" mutate-branches --tx-index 0 < "$TMPDIR/gbt_win.json")

W_C1=$(jfield "$TMPDIR/tpl_win.json" coinbase1)
W_C2=$(jfield "$TMPDIR/tpl_win.json" coinbase2)
W_MB=$(jfield "$TMPDIR/tpl_win.json" merkle_branches)
W_PREV=$(jfield "$TMPDIR/tpl_win.json" prev_hash)
W_VER=$(jfield "$TMPDIR/tpl_win.json" version)
W_NBITS=$(jfield "$TMPDIR/tpl_win.json" nbits)
W_NTIME=$(jfield "$TMPDIR/tpl_win.json" ntime)
W_BR_N=$(jfield "$TMPDIR/tpl_win.json" branch_count)

SH_C1=$(jfield "$TMPDIR/tpl_sharer.json" coinbase1)
SH_C2=$(jfield "$TMPDIR/tpl_sharer.json" coinbase2)
LA_C1=$(jfield "$TMPDIR/tpl_layout.json" coinbase1)
LA_C2=$(jfield "$TMPDIR/tpl_layout.json" coinbase2)

ST_C1=$(jfield "$TMPDIR/tpl_stale.json" coinbase1)
ST_C2=$(jfield "$TMPDIR/tpl_stale.json" coinbase2)
ST_MB=$(jfield "$TMPDIR/tpl_stale.json" merkle_branches)
ST_BR_N=$(jfield "$TMPDIR/tpl_stale.json" branch_count)

PREV_105_STRATUM=$(python3 -c 'import sys; sys.path.insert(0,"backend/tests"); from regtest_winning_template import block_hash_to_stratum_prev_hash; print(block_hash_to_stratum_prev_hash(sys.argv[1]).hex())' "$H105_HASH")

check "GBT active template has 3 merkle branches (5 txs) and stale template has 2 (4 txs)" \
  test "$W_BR_N" = 3 -a "$ST_BR_N" = 2

echo "== 3. insert Stratum v1 templates as least-privilege collector role"
sql_as collector "
INSERT INTO sources (name, site, replica) VALUES
  ('RegtestWinner',       'e2e', 'a'),
  ('RegtestWinner',       'e2e', 'b'),
  ('RegtestSharer',       'e2e', 'a'),
  ('RegtestLayoutOnly',   'e2e', 'a'),
  ('RegtestWrongLayout',  'e2e', 'a'),
  ('RegtestPartial',      'e2e', 'a'),
  ('RegtestStalePool',    'e2e', 'a'),
  ('RegtestMutatedFirst', 'e2e', 'a'),
  ('RegtestWrongParent',  'e2e', 'a'),
  ('RegtestWrongHeight',  'e2e', 'a'),
  ('RegtestOther',        'e2e', 'a');

INSERT INTO templates (
  source_id, received_at, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
  version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length, latency_ms, latency_method
)
SELECT s.id, to_timestamp($W_NTIME) - interval '10 seconds' + v.ms * interval '1 ms',
       v.h, v.job, decode(v.prev, 'hex'), decode(v.c1, 'hex'), decode(v.c2, 'hex'), decode(v.mb, 'hex'),
       $W_VER, $W_NBITS, $W_NTIME, true, decode(v.en1, 'hex'), v.en2_len, v.lat, v.lat_m::latency_method
FROM (VALUES
  (107, 'RegtestWinner',       'a', 'win-a-1', 0,    '$W_PREV',          '$W_C1',  '$W_C2',  '$W_MB',        '11223344', 8, 12.5::real, 'tcp'),
  (107, 'RegtestWinner',       'a', 'win-a-2', 2000, '$W_PREV',          '$W_C1',  '$W_C2',  '$W_MB',        '11223344', 8, 99.0::real, 'tcp'),
  (107, 'RegtestSharer',       'a', 'sh-1',    100,  '$W_PREV',          '$SH_C1', '$SH_C2', '$W_MB',        '0102',     8, NULL::real, NULL),
  (107, 'RegtestLayoutOnly',   'a', 'lo-1',    150,  '$W_PREV',          '$LA_C1', '$LA_C2', '$W_MB',        '33445566', 8, NULL::real, NULL),
  (107, 'RegtestWrongLayout',  'a', 'wl-1',    200,  '$W_PREV',          '$W_C1',  '$W_C2',  '$W_MB',        '11223344', 4, NULL::real, NULL),
  (107, 'RegtestWinner',       'b', 'win-b-1', 300,  '$W_PREV',          '$W_C1',  '$W_C2',  '$W_MB',        '55667788', 8, NULL::real, NULL),
  (107, 'RegtestPartial',      'a', 'pt-1',    400,  '$W_PREV',          '$W_C1',  '$W_C2',  '$MB_PARTIAL',  '11223344', 8, NULL::real, NULL),
  (107, 'RegtestStalePool',    'a', 'st-1',    500,  '$W_PREV',          '$ST_C1', '$ST_C2', '$ST_MB',       '77889900', 8, 8.25::real, 'tcp'),
  (107, 'RegtestMutatedFirst', 'a', 'mf-1',    600,  '$W_PREV',          '$W_C1',  '$W_C2',  '$MB_MUT_FIRST','11223344', 8, NULL::real, NULL),
  (107, 'RegtestWrongParent',  'a', 'wp-1',    700,  '$PREV_105_STRATUM','$W_C1',  '$W_C2',  '$MB_MUT_FIRST','11223344', 8, NULL::real, NULL),
  (106, 'RegtestWrongHeight',  'a', 'wh-1',    800,  '$W_PREV',          '$W_C1',  '$W_C2',  '$W_MB',        '11223344', 8, NULL::real, NULL)
) v(h, pool, rep, job, ms, prev, c1, c2, mb, en1, en2_len, lat, lat_m)
JOIN sources s ON s.name = v.pool AND s.replica = v.rep;
" >/dev/null
check "stratum_prev_hash_to_block_hash decodes template prev_hash to parent block 106" \
  sql_is web "SELECT encode(stratum_prev_hash_to_block_hash(prev_hash), 'hex') FROM templates t JOIN sources s ON s.id = t.source_id WHERE t.height = 107 AND t.received_at >= to_timestamp($W_NTIME) - interval '1 hour' AND s.name = 'RegtestWinner' LIMIT 1" "$H106_HASH"

echo "== 4. mine active block W and competing stale block S at height 107"
# Winning miner uses its own extranonce1 (aabbccdd), distinct from both collector connections (11223344, 55667788)
python3 "$HELPER" mine-block --en1 aabbccdd --en2 0001020304050607 < "$TMPDIR/tpl_win.json" > "$TMPDIR/mined_win.json"
W_HASH=$(jfield "$TMPDIR/mined_win.json" block_hash)
W_ROOT=$(jfield "$TMPDIR/mined_win.json" merkle_root)
W_CB_TXID=$(jfield "$TMPDIR/mined_win.json" coinbase_txid_internal)
W_CB_STRIP=$(jfield "$TMPDIR/mined_win.json" coinbase_stripped)
W_SUBMIT=$(cli submitblock "$(jfield "$TMPDIR/mined_win.json" block_hex)")
check "submitblock accepted real PoW block W at height 107" test -z "$W_SUBMIT" -a "$(cli getbestblockhash)" = "$W_HASH"

python3 "$HELPER" mine-block --en1 deadbeef --en2 1020304050607080 < "$TMPDIR/tpl_stale.json" > "$TMPDIR/mined_stale.json"
S_HASH=$(jfield "$TMPDIR/mined_stale.json" block_hash)
S_ROOT=$(jfield "$TMPDIR/mined_stale.json" merkle_root)
S_CB_TXID=$(jfield "$TMPDIR/mined_stale.json" coinbase_txid_internal)
S_CB_STRIP=$(jfield "$TMPDIR/mined_stale.json" coinbase_stripped)
cli submitblock "$(jfield "$TMPDIR/mined_stale.json" block_hex)" >/dev/null
check "competing block S stored on node as valid-headers fork while W remains active tip" bash -c "
  [ \"\$(docker exec '$BTC' bitcoin-cli -regtest -rpcuser=test -rpcpassword=test getbestblockhash)\" = '$W_HASH' ] &&
  tips=\$(docker exec '$BTC' bitcoin-cli -regtest -rpcuser=test -rpcpassword=test getchaintips | tr -d ' \n') &&
  [[ \"\$tips\" == *'\"hash\":\"$S_HASH\"'*'\"status\":\"valid-headers\"'* ]]
"

echo "== 5. verify backend ingestion of W (blocks) and S (stale_blocks)"
check "backend stored W via ZMQ with coinbase facts and pool identification" \
  retry 90 sql_is web "SELECT height || '|' || tx_count || '|' || seen_via || '|' || (mining_pool->>'name') FROM blocks_best WHERE block_hash = '\\x$W_HASH'" "107|5|zmq|RegtestWinner"
check "W's stored merkle_root, coinbase_txid, stripped SegWit coinbase_tx and merkle_branches match mined block" \
  sql_is web "SELECT (encode(merkle_root,'hex')='$W_ROOT' AND encode(coinbase_txid,'hex')='$W_CB_TXID' AND encode(coinbase_tx,'hex')='$W_CB_STRIP' AND encode(merkle_branches,'hex')='$W_MB') FROM blocks_best WHERE block_hash = '\\x$W_HASH'" t

check "backend stored competing stale block S with full coinbase facts and pool identification" \
  retry 90 sql_is web "SELECT height || '|' || full_block || '|' || tx_count || '|' || (mining_pool->>'name') FROM stale_blocks WHERE block_hash = '\\x$S_HASH' AND merkle_branches IS NOT NULL AND coinbase_tx IS NOT NULL" "107|true|4|RegtestStalePool"
check "S's stored merkle_root, coinbase_txid, stripped SegWit coinbase_tx and merkle_branches match mined stale block" \
  sql_is web "SELECT (encode(merkle_root,'hex')='$S_ROOT' AND encode(coinbase_txid,'hex')='$S_CB_TXID' AND encode(coinbase_tx,'hex')='$S_CB_STRIP' AND encode(merkle_branches,'hex')='$ST_MB') FROM stale_blocks WHERE block_hash = '\\x$S_HASH'" t

echo "== 6. verify block_template_matches() and stale_block_template_matches() as web role"
check "active block_template_matches(107,107) isolates W only (never S)" \
  sql_is web "SELECT string_agg(DISTINCT block_hash, ',') FROM block_template_matches(107, 107)" "$W_HASH"
check "Winner/a: full_match, depth 3/3, coinbase prefix+suffix+layout, n_rows=2, block_pool=RegtestWinner" \
  sql_is web "SELECT full_match || '|' || match_depth || '|' || branches || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout || '|' || n_rows || '|' || block_pool FROM block_template_matches(107, 107) WHERE pool = 'RegtestWinner' AND replica = 'a'" "true|3|3|true|true|true|2|RegtestWinner"
check "Winner/b (different collector extranonce1, same length): full_match + coinbase prefix+suffix+layout" \
  sql_is web "SELECT full_match || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout || '|' || n_rows FROM block_template_matches(107, 107) WHERE pool = 'RegtestWinner' AND replica = 'b'" "true|true|true|true|1"
check "Sharer (same tx set, wrong coinbase1+coinbase2+extranonce): full_match, no coinbase fit" \
  sql_is web "SELECT full_match || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout FROM block_template_matches(107, 107) WHERE pool = 'RegtestSharer'" "true|false|false|false"
check "LayoutOnly (same tx set + extranonce layout, different coinbase1 tag): prefix=f, suffix=t, layout=t" \
  sql_is web "SELECT full_match || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout FROM block_template_matches(107, 107) WHERE pool = 'RegtestLayoutOnly'" "true|false|true|true"
check "WrongLayout (same tx set + brackets, wrong extranonce2_length): prefix=t, suffix=t, layout=f" \
  sql_is web "SELECT full_match || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout FROM block_template_matches(107, 107) WHERE pool = 'RegtestWrongLayout'" "true|true|true|false"
check "Partial (mutated 4th tx): full_match=f, match_depth=2 of 3" \
  sql_is web "SELECT full_match || '|' || match_depth || '|' || branches FROM block_template_matches(107, 107) WHERE pool = 'RegtestPartial'" "false|2|3"
check "StalePool template (3 txs) is NOT a full match for 4-tx active block W" \
  sql_is web "SELECT full_match || '|' || match_depth || '|' || branches FROM block_template_matches(107, 107) WHERE pool = 'RegtestStalePool'" "false|2|2"
check "negative non-matches absent (MutatedFirst, WrongParent, WrongHeight)" \
  sql_is web "SELECT count(*) FROM block_template_matches(107, 107) WHERE pool IN ('RegtestMutatedFirst', 'RegtestWrongParent', 'RegtestWrongHeight')" 0
check "active match ordering: full matches by first_received, then partial matches" \
  sql_is web "SELECT string_agg(pool || '/' || replica, ',') FROM block_template_matches(107, 107)" \
  "RegtestWinner/a,RegtestSharer/a,RegtestLayoutOnly/a,RegtestWrongLayout/a,RegtestWinner/b,RegtestPartial/a,RegtestStalePool/a"

check "stale_block_template_matches(107,107) isolates S only (never W)" \
  sql_is web "SELECT string_agg(DISTINCT block_hash, ',') FROM stale_block_template_matches(107, 107)" "$S_HASH"
check "StalePool/a verified on stale block S (full_match, depth 2/2, coinbase prefix+suffix+layout)" \
  sql_is web "SELECT full_match || '|' || match_depth || '|' || branches || '|' || coinbase_prefix || '|' || coinbase_suffix || '|' || coinbase_layout || '|' || block_pool FROM stale_block_template_matches(107, 107) WHERE pool = 'RegtestStalePool'" "true|2|2|true|true|true|RegtestStalePool"
check "Winner template is NOT a full match for stale block S" \
  sql_is web "SELECT count(*) FROM stale_block_template_matches(107, 107) WHERE pool = 'RegtestWinner' AND full_match" 0
check "backend role can call both match functions; collector role cannot" bash -c "
  [ \"\$(docker exec '$PG' psql -h localhost -U backend -d postgres -v ON_ERROR_STOP=1 -At -c 'SELECT count(*) FROM block_template_matches(107, 107) WHERE full_match')\" = 5 ] &&
  [ \"\$(docker exec '$PG' psql -h localhost -U backend -d postgres -v ON_ERROR_STOP=1 -At -c 'SELECT count(*) FROM stale_block_template_matches(107, 107) WHERE full_match')\" = 1 ] &&
  ! docker exec '$PG' psql -h localhost -U collector -d postgres -v ON_ERROR_STOP=1 -At -c 'SELECT 1 FROM block_template_matches(107, 107)' >/dev/null 2>&1 &&
  ! docker exec '$PG' psql -h localhost -U collector -d postgres -v ON_ERROR_STOP=1 -At -c 'SELECT 1 FROM stale_block_template_matches(107, 107)' >/dev/null 2>&1
"

echo "== 7. verify web SQL read joins (blocks_best, sources rank, first-copy latency)"
check "web getMatchRows join ranks Winner connections a=1, b=2 with timing=true" \
  sql_is web "
    SELECT string_agg(m.pool || ':' || r.conn || ':' || r.timing, ',' ORDER BY r.conn)
      FROM block_template_matches(107, 107) m
      JOIN blocks_best b ON b.height = m.height AND m.block_hash = encode(b.block_hash, 'hex')
      JOIN (SELECT id, dense_rank() OVER (PARTITION BY name ORDER BY NOT timing_source(kind), site COLLATE \"C\", replica COLLATE \"C\")::int AS conn,
                   timing_source(kind) AS timing FROM sources) r ON r.id = m.source_id
     WHERE m.pool = 'RegtestWinner' AND m.full_match
  " "RegtestWinner:1:true,RegtestWinner:2:true"
check "first-copy latency picks Winner/a's first copy (12.5 ms), not re-send (99.0 ms)" \
  sql_is web "
    SELECT t.latency_ms || '|' || t.latency_method::text
      FROM block_template_matches(107, 107) m
      JOIN templates t ON t.height = 107 AND t.source_id = m.source_id AND t.received_at = m.first_received
     WHERE m.pool = 'RegtestWinner' AND m.replica = 'a'
  " "12.5|tcp"

echo "== 8. empty block edge case at height 108"
cli getblocktemplate '{"rules":["segwit"]}' > "$TMPDIR/gbt_empty.json"
python3 "$HELPER" make-template --pool-tag "/regtest-winner/" --en1-len 4 --en2-len 8 < "$TMPDIR/gbt_empty.json" > "$TMPDIR/tpl_empty_win.json"
python3 "$HELPER" make-template --pool-tag "/regtest-other/"  --en1-len 4 --en2-len 8 --alt-payout < "$TMPDIR/gbt_empty.json" > "$TMPDIR/tpl_empty_other.json"
E_PREV=$(jfield "$TMPDIR/tpl_empty_win.json" prev_hash)
E_VER=$(jfield "$TMPDIR/tpl_empty_win.json" version)
E_NBITS=$(jfield "$TMPDIR/tpl_empty_win.json" nbits)
E_NTIME=$(jfield "$TMPDIR/tpl_empty_win.json" ntime)
EW_C1=$(jfield "$TMPDIR/tpl_empty_win.json" coinbase1)
EW_C2=$(jfield "$TMPDIR/tpl_empty_win.json" coinbase2)
EO_C1=$(jfield "$TMPDIR/tpl_empty_other.json" coinbase1)
EO_C2=$(jfield "$TMPDIR/tpl_empty_other.json" coinbase2)
sql_as collector "
INSERT INTO templates (
  source_id, received_at, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
  version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length
)
SELECT s.id, to_timestamp($E_NTIME) - interval '5 seconds', 108, v.job, decode('$E_PREV', 'hex'),
       decode(v.c1, 'hex'), decode(v.c2, 'hex'), '\\x'::bytea, $E_VER, $E_NBITS, $E_NTIME, true, decode('11223344', 'hex'), 8
FROM (VALUES
  ('RegtestWinner', 'a', 'emp-w', '$EW_C1', '$EW_C2'),
  ('RegtestOther',  'a', 'emp-o', '$EO_C1', '$EO_C2')
) v(pool, rep, job, c1, c2)
JOIN sources s ON s.name = v.pool AND s.replica = v.rep;
" >/dev/null
python3 "$HELPER" mine-block --en1 ccdd1122 --en2 0102030405060708 < "$TMPDIR/tpl_empty_win.json" > "$TMPDIR/mined_empty.json"
E_HASH=$(jfield "$TMPDIR/mined_empty.json" block_hash)
E_SUBMIT=$(cli submitblock "$(jfield "$TMPDIR/mined_empty.json" block_hex)")
check "submitblock accepted empty PoW block E at height 108" test -z "$E_SUBMIT" -a "$(cli getbestblockhash)" = "$E_HASH"
check "backend stored empty block E with 0 branches and coinbase bytes" \
  retry 90 sql_is web "SELECT height || '|' || tx_count || '|' || length(merkle_branches) || '|' || (coinbase_tx IS NOT NULL) FROM blocks_best WHERE block_hash = '\\x$E_HASH'" "108|1|0|true"
check "empty block matches both empty templates with branches=0, coinbase fits Winner only" \
  sql_is web "SELECT string_agg(pool || ':' || full_match || ':' || branches || ':' || (coinbase_prefix AND coinbase_suffix AND coinbase_layout), ',' ORDER BY pool) FROM block_template_matches(108, 108)" \
  "RegtestOther:true:0:false,RegtestWinner:true:0:true"

if [ "$WITH_WEB" = 1 ]; then
  echo "== 9. verify web /api/block-template-matches route handler against regtest Postgres"
  cat > "$TMPDIR/check_web.ts" <<'EOF'
import assert from "node:assert/strict";
import { GET } from "./app/api/block-template-matches/route";

async function main() {
  const r107 = await (await GET(new Request("http://localhost/api/block-template-matches?height=107"))).json();
  assert.equal(r107.height, 107);
  assert.equal(r107.blocks.length, 1);
  const b = r107.blocks[0];
  assert.equal(b.hash, process.env.W_HASH);
  assert.equal(b.pool, "RegtestWinner");
  assert.equal(b.state, "verified");
  assert.equal(b.transactions_known, true);
  assert.equal(b.coinbase_known, true);
  assert.notEqual(b.seen_ms, null);
  assert.deepEqual(
    b.matches.map((m: { pool: string; connection: string; coinbase: string; templates: number; lat_ms: number | null }) =>
      [m.pool, m.connection, m.coinbase, m.templates, m.lat_ms]),
    [
      ["RegtestWinner", "a", "coinbase", 2, 12.5],
      ["RegtestSharer", "a", "merkle", 1, null],
      ["RegtestLayoutOnly", "a", "layout", 1, null],
      ["RegtestWrongLayout", "a", "coinbase", 1, null],
      ["RegtestWinner", "b", "coinbase", 1, null],
    ]
  );
  assert.equal(JSON.stringify(r107).includes("win-a-1"), false);

  assert.equal(r107.stale_blocks.length, 1);
  const s = r107.stale_blocks[0];
  assert.equal(s.hash, process.env.S_HASH);
  assert.equal(s.pool, "RegtestStalePool");
  assert.equal(s.full_block, true);
  assert.equal(s.state, "verified");
  assert.equal(s.transactions_known, true);
  assert.equal(s.coinbase_known, true);
  assert.deepEqual(
    s.matches.map((m: { pool: string; connection: string; coinbase: string; lat_ms: number | null }) =>
      [m.pool, m.connection, m.coinbase, m.lat_ms]),
    [["RegtestStalePool", "a", "coinbase", 8.25]]
  );

  const r108 = await (await GET(new Request("http://localhost/api/block-template-matches?height=108"))).json();
  assert.equal(r108.blocks.length, 1);
  assert.equal(r108.blocks[0].hash, process.env.E_HASH);
  assert.equal(r108.blocks[0].state, "empty_block");
  assert.deepEqual(r108.blocks[0].matches, []);
  assert.deepEqual(r108.stale_blocks, []);
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
EOF
  if docker run --rm --network "$NET" -v "$PWD/web:/src-web:ro" -v "$TMPDIR/check_web.ts:/check_web.ts:ro" \
      -e PG_HOST="$PG" -e PG_PORT=5432 -e PG_DATABASE=postgres -e PG_USER=web -e PG_PASSWORD=web \
      -e PG_SSLMODE=disable -e ENABLE_HISTORICAL_DATA=true -e POOL_BLACKLIST="" \
      -e W_HASH="$W_HASH" -e S_HASH="$S_HASH" -e E_HASH="$E_HASH" \
      "$IMAGE_NODE" sh -ec '
        cp -r /src-web /tmp/web && cd /tmp/web
        npm ci --no-audit --no-fund >/dev/null 2>&1
        cp /check_web.ts /tmp/web/check_web.ts
        npx tsx /tmp/web/check_web.ts
      ' >"$TMPDIR/web_check.log" 2>&1; then
    echo "  PASS  web /api/block-template-matches returns verified active + stale matches and empty_block"
    ok=$((ok+1))
  else
    echo "  FAIL  web /api/block-template-matches returns verified active + stale matches and empty_block"
    cat "$TMPDIR/web_check.log"
    bad=$((bad+1))
  fi
fi

echo "== backend logs (blocks / stale / coinbase)"
docker logs "$BE" 2>&1 | grep -iE "Processed new|stale|coinbase" | tail -20
echo "RESULT: $ok passed, $bad failed"
[ "$bad" = 0 ]
