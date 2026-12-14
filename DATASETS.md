# Datasets

stratum.work's curated history as static [Parquet](https://parquet.apache.org/) files, for questions the site's
pages and API don't answer: any range of blocks, every fork, every difficulty epoch's template providers. Query the files in place
with [DuckDB](https://duckdb.org/) (it reads Parquet over HTTPS, fetching only the columns and row groups a query
needs), or download them. No database access, and no per-client limit like the API's per-height routes.

The words follow the [glossary](docs/glossary.md) (feed, pool, template provider, episode); what each value is and
how it is measured is in [docs/methodology.md](docs/methodology.md).

**Where:** `https://data.stratum.work` (written `$BASE` below), served over HTTPS with no key and no per-client
budget like the API's per-height routes. The site itself is on `stratum.work`, so a client with an allowlist (an AI
assistant's allowed domains, a proxy) needs **both domains, `stratum.work` and `data.stratum.work`**, as two exact
entries. The same layout comes out of the exporter locally ([below](#making-the-files)), so `$BASE` can also be a
directory.

## Layout

```
$BASE/index.json                            what is published: tables, columns, files, rows, checksums
$BASE/blocks/epoch-484.parquet              one file per difficulty epoch (heights 484 × 2,016 … + 2,015)
$BASE/template_set_heights/epoch-484.parquet
$BASE/template_set_feeds/epoch-484.parquet
$BASE/template_set_pairs/epoch-484.parquet
$BASE/provider_epochs/epoch-484.parquet     template providers, per epoch, as the site derives them
$BASE/provider_nodes/epoch-484.parquet
$BASE/providers/epoch-484.parquet
$BASE/fork_episodes.parquet                 one file each
$BASE/fork_episode_pools.parquet
$BASE/stale_blocks.parquet
$BASE/chain_reorgs.parquet
$BASE/pools.parquet
```

- **Partitioned by Bitcoin time, not by date:** epoch `N` holds heights `2016·N` to `2016·N + 2015`. Header times
  (`block_time`) are set by miners and aren't monotonic, so heights are the axis; times are columns.
- **Heights up to our tip minus 6** (`exported_to_height` in `index.json`). The current epoch's files grow each day
  (`complete: false`) until the epoch ends.
- **Files change only when their rows do.** A run writes a file again only if its rows changed: a reorg near the
  tip, a block's findings recomputed, a pool name filled in for a block that was unidentified, transaction sets
  counted for older heights, or a table's schema version bumped. Old epochs are re-checked in rotation, so a change
  reaches its file within a few weeks at most. The fork and pool files are rewritten whenever they change.
- **`index.json`:** `exported_to_height`, `tip_height`, `first_height`, `generated_at`, `epoch_blocks` (2,016), and per
  table its `schema_version`, `columns` (name and type) and `files`: `path` (relative to `$BASE`), `epoch`,
  `first_height`, `last_height`, `rows`, `bytes`, `sha256` (of the file), `rows_sha256` (of its rows, which
  decides rewrites), `complete`, `written_at` and `checked_at`. Check a download against `sha256`.
- Hashes are hex strings. Block, parent and transaction hashes and `merkle_root` are in display (explorer) order;
  `merkle_branches` and the coinbase are as stored (internal byte order, as in the templates). Times are UTC
  timestamps (µs).

## Tables

### Facts, from the database

**`blocks`**: every block we stored, the active chain's and stale ones (two rows at a height is a race).

| Column | What |
|---|---|
| `height`, `block_hash` | |
| `active` | on our node's active chain now (false: a stale block, see `stale_blocks`) |
| `block_time` | header time (miner-set) |
| `seen_at`, `seen_via` | when the block reached our node (ZMQ), and how it was stored (`zmq`, `reconcile`, or null when synced). **Only from height 976,000**; never substitute `block_time` |
| `pool_id`, `pool`, `pool_method` | the pool the block was identified with when stored (by coinbase output address, else tag; [how](docs/methodology.md#blocks)). Names are historical: an older block keeps the name it was identified with |
| `findings` | the per-block analyses' flags: `prev_hash_fork` (our feeds built on two parents at this height), `invalid_coinbase_no_merkle`. Older history has no fork flag, so an empty list is not evidence of no fork; use `fork_episodes` |
| `tx_count`, `size`, `weight`, `version`, `bits` (hex), `nonce`, `difficulty`, `merkle_root` | header and block facts from our node |
| `coinbase_txid`, `coinbase_script_sig`, `coinbase_tx`, `merkle_branches` | the coinbase, and its merkle path (32-byte siblings concatenated, as in a template: equal paths mean the template carried exactly the block's transaction set) |
| `mining_pool`, `analysis` | the stored JSON, as the API serves it (job ids dropped) |

**`template_set_heights`, `template_set_feeds`, `template_set_pairs`**: the transaction-set counts per height behind
template providers ([how](docs/methodology.md#template-providers)). A transaction set is a template's merkle branches
(the coinbase excluded), counted for templates at height `h` received inside `h`'s window and built on the block at
`h − 1`; empty templates are never counted. A *node* is (`feed`, pool paid): the feed (the pool whose endpoint we
collect, by name) and the pool its templates' coinbase pays (`pool_id`, null = unidentified). A feed's connections
count as one. `first_received` / `last_received` are over the node's connections other than VPN ones: a VPN
connection's templates count, its receive times (which include the tunnel) never do, so a node seen only through VPN
connections has them null ([VPN connections](docs/methodology.md#several-connections-per-pool)).

| Table | Columns |
|---|---|
| `template_set_heights` | `height`, `templates` (non-empty templates counted), `filled_at`. A height missing here isn't counted yet |
| `template_set_feeds` | `height`, `feed`, `pool_id`, `pool` (its name now), `sets` (distinct sets), `templates`, `first_received`, `last_received` |
| `template_set_pairs` | `height`, `feed_a`, `pool_a`, `feed_b`, `pool_b`, `shared` (sets both nodes received; only pairs sharing one or more) |

Counts add up over heights: a set at one height is a different unit from the same set at another.

**`stale_blocks`**: blocks on a branch other than our node's active chain, from our node or imported from the public
[stale-blocks dataset](https://github.com/bitcoin-data/stale-blocks) (`header_source`). `stale` is false once a later
reorg made the block active again (`reorged_in_at`). **`chain_reorgs`**: switches of our node's active chain.
**`pools`**: the pool definitions blocks are identified against (from
[mempool/mining-pools](https://github.com/mempool/mining-pools)): `id`, `name`, `slug`, `link`, `tags`, `addresses`.

### The site's judgements, from its API

These are the site's own results, converted from the API so they match what the pages show. They are judgements
made at read time from the facts above and the templates, by the rules in the methodology, and can change as those
rules do (a file is rewritten when they change).

**`fork_episodes`, `fork_episode_pools`** (`/api/forks?range=all`): templates built on a parent other than the active
chain's block, as episodes, one per parent ([rules](docs/methodology.md#forks)).

| Column | What |
|---|---|
| `parent`, `height`, `heights` | the parent built on (display order), the episode's height and every height its templates carried. For `other_chain` these are another chain's heights (e.g. 6,976,415); place an episode on Bitcoin's heights at `tip_at_first + 1`, as the site does |
| `kind` | `stale` (a recorded stale block); for a parent we never recorded, inferred: `bitcoin_block`, `never_appeared`, `other_chain`, `invalid_parent`, `undetermined`; `invalid_coinbase` (a finding with no fork at its height) |
| `first_received`, `last_received`, `duration_ms`, `templates`, `pools` | the episode's span and size (exact copies on a pool's connections count once; times never from VPN connections: null for an episode only they saw) |
| `auxpow_templates`, `auxpow_share` | templates carrying a merge-mining commitment (null for a stale parent) |
| `tip_at_first`, `tip_at_last` | our node's tip when the episode's first and last templates arrived |
| `tip_offset`, `nbits`, `bitcoin_bits`, `bitcoin_difficulty`, `pow_ok`, `pow_bits`, `in_stale_blocks`, `stale_block_*` | the facts the kind is inferred from |
| `invalid_coinbase` | the invalid-coinbase finding at the height (JSON), if any |
| `providers`, `provider_groups` | template providers among the episode's pools in the epoch it began in (null before that epoch is counted) |

`fork_episode_pools`: per episode (`parent`, `height`) each `pool` with its `connections` (`a`, `b`, …) and
`templates`.

**`provider_epochs`, `provider_nodes`, `providers`** (`/api/template-providers/evidence?epoch=N`): one epoch's
template providers ([rules](docs/methodology.md#template-providers)). `provider_epochs`: the epoch's heights,
`heights_counted`, `blocks`, `complete`, the rule's `share_min` and `sets_min`, and blocks not credited to a provider
(`miner_built_blocks`, `not_on_our_feeds_blocks`, `unidentified_blocks`). `provider_nodes`: each `node` (`feed`, `pool`
paid) with its `sets`, `templates` and `provider` (an index into that epoch's `providers`). `providers`: `feeds`,
`payers`, `nodes`, `blocks` and `block_pools` (JSON) per `provider`.

### Publication boundary

This is a curated export of the tables above, not a general dump of the data stratum.work collects. Raw templates
(the `mining.notify` messages), per-connection timing and the mempool are not published. **No raw-template export or
backfill is planned.** Future additions stay curated and require an explicit scope decision; a raw `templates` table
or raw `mining.notify` fields must not be added as routine follow-up work.

Pools excluded from the live site are included, as in the API's analysis routes: the files hold heights at or below
our tip only. No job id (dropped at any depth in the stored JSON, as the API does), extranonce, collector account or
connection's location is published; connections are letters.

## Example queries

DuckDB, from its CLI or Python (`pip install duckdb`; these were run with DuckDB 2.0.1). Over HTTPS, list the files you need (DuckDB can't list a
web directory); `index.json` has them all.

```sql
SET VARIABLE base = 'https://data.stratum.work';   -- $BASE (or a local directory)

-- Blocks by pool in one difficulty epoch
SELECT pool, count(*) AS blocks
  FROM read_parquet(getvariable('base') || '/blocks/epoch-484.parquet')
 WHERE active GROUP BY pool ORDER BY blocks DESC;

-- Every fork episode by kind, per year
SELECT year(first_received) AS year, kind, count(*) AS episodes, sum(templates) AS templates
  FROM read_parquet(getvariable('base') || '/fork_episodes.parquet')
 GROUP BY ALL ORDER BY year, episodes DESC;

-- Stale blocks we recorded, with the pools that built on them
SELECT e.height, e.stale_block_miner, list(p.pool ORDER BY p.pool) AS built_on_it
  FROM read_parquet(getvariable('base') || '/fork_episodes.parquet') e
  JOIN read_parquet(getvariable('base') || '/fork_episode_pools.parquet') p USING (parent, height)
 WHERE e.kind = 'stale' GROUP BY ALL ORDER BY e.height DESC LIMIT 10;

-- Template providers' block shares, last full epoch
SELECT provider, feeds, blocks, round(100 * blocks / sum(blocks) OVER (), 1) AS pct
  FROM read_parquet(getvariable('base') || '/providers/epoch-484.parquet') ORDER BY blocks DESC;

-- Pairs of nodes with the most sets in common over an epoch (the input of the provider rule)
SELECT feed_a, pool_a, feed_b, pool_b, sum(shared) AS shared
  FROM read_parquet(getvariable('base') || '/template_set_pairs/epoch-484.parquet')
 GROUP BY ALL ORDER BY shared DESC LIMIT 10;
```

Several epochs: build the file list from `index.json` (Python, runs as written):

```python
import duckdb, json, urllib.request

base = "https://data.stratum.work"                 # $BASE
with urllib.request.urlopen(f"{base}/index.json") as r:
    index = json.load(r)
files = [f"{base}/{f['path']}" for f in index["tables"]["blocks"]["files"] if f["epoch"] >= 478]
duckdb.sql(f"""SELECT height // 2016 AS epoch, count(*) FILTER (WHERE seen_at IS NOT NULL) AS with_arrival,
                      count(*) AS blocks
                 FROM read_parquet({files}) WHERE active GROUP BY ALL ORDER BY epoch""").show()
```

## Making the files

`python -m dataset_export` (in the backend image) writes this layout to a directory:

```bash
python -m dataset_export --out ./datasets --api-url https://stratum.work   # API-derived tables from a site
```

| Setting | Default | What |
|---|---|---|
| `--out` / `DATASET_EXPORT_OUT` | (required) | the directory; an existing `index.json` there is read, so runs are incremental |
| `--api-url` / `DATASET_API_URL` | unset: skip the API-derived tables | the site whose `/api/forks` and `/api/template-providers/evidence` to convert |
| `--settle` | `6` | export heights up to our tip minus this |
| `--recent-heights` | `288` | re-read every epoch holding the last N exported heights, each run |
| `--max-epochs` | `4` | other epochs per run: never-written ones first, then those checked longest ago |
| `--epochs N[-M]` | | read exactly these epochs instead |
| `PG_HOST`, `PG_PORT`, `PG_DATABASE`, `PG_USER` (`export`), `PG_PASSWORD`, `PG_SSLMODE`, `PG_SSLROOTCERT` | as the backend | the database, as a user in the `stratum_export` role (read-only: the tables above, nothing else) |

Each epoch is read in one read-only transaction by height range, with a pause of a second between API requests, so
a run is light on the database and the site. Runs are incremental against the `--out` directory: give each run the
previous run's output (an empty directory starts over, with the recent epochs and `--max-epochs` others). Publishing the directory (copying changed files and
then `index.json`) is the deployment's job.
