/**
 * The exclusion invariant (POOL_BLACKLIST hides live streaming only): an excluded pool's live work (the stream, the
 * realtime pre-fill, templates above our tip) is in no API response; every analysis route keeps it at mined heights,
 * each such path allowed with its reason. Every route under app/api is found on disk, so a new route fails
 * this suite until it has a case here. Each case is called twice against one seeded, migrated database (as a user in
 * the stratum_web role):
 *   - with no blacklist: the excluded name must appear, so the seed reaches that route (a known-case gate);
 *   - with POOL_BLACKLIST set: the name (case-insensitive) must appear nowhere except at the JSON paths of that case's
 *     allowlist, every allowlist entry must still be hit (a stale entry fails), and the control pool must appear.
 * The allowlist holds documented behaviour that keeps the name, each entry with the reason the code gives for it. A
 * route that shows the pool's history (Forks) also checks by value that none of its work above the tip is served
 * (`aboveTip`: present without the blacklist, absent with it).
 *
 * Seed (synthetic names only): feeds ExcludedPoolX (excluded) and ControlPoolY, both with templates, on a short chain
 * B(H-2) mined by the excluded pool, B(H-1) by the control pool, B(H) by the control pool (the tip, seconds old),
 * plus a stale block S at H-1 mined by the excluded pool. Templates at H on B(H-1), on S (a stale parent), on U (an
 * unknown parent, both feeds) and on UX (an unknown parent only the excluded feed built on); at H+1 (above the tip)
 * on B(H) and on UA (an unknown parent at H, both feeds; one of the excluded feed's inside U's drill-in minutes). The control feed's templates at H also name the excluded pool in their coinbase (a payee), and the
 * transaction-set counts behind template providers have the control feed paying the excluded pool. An invalid-coinbase
 * finding on B(H) lists both pools as offenders. The forks summaries are filled by the functions the backend calls.
 *
 * Holds TIP_LOCK (like pgForks, pgBlocksBest and pgTemplateProviders), since its tip must be the highest block while
 * it runs. Skipped unless a test database is configured:
 *
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { templateIdSuffix } from '../connectionMask';
import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();
const TIP_LOCK = 72_010_261;                // the same key in pgForks, pgBlocksBest and pgTemplateProviders

const EXCLUDED = 'ExcludedPoolX';
const CONTROL = 'ControlPoolY';
const EXCLUDED_RE = new RegExp(EXCLUDED, 'i');
const CONTROL_RE = new RegExp(CONTROL, 'i');

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url));
const API_DIR = join(APP_DIR, 'api');

/** Every route under app/api, as its directory relative to app/api ('forks', 'tx/[txid]'). */
function discoverRoutes(dir = API_DIR): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...discoverRoutes(p));
    else if (name === 'route.ts') out.push(relative(API_DIR, dir).split(sep).join('/'));
  }
  return out.sort();
}

/** Every non-API route.ts under app/ (llms.txt, llms/*, opengraph-image, twitter-image), relative to app/. */
function discoverNonApiRoutes(dir = APP_DIR): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (p === API_DIR) continue;
    if (statSync(p).isDirectory()) out.push(...discoverNonApiRoutes(p));
    else if (name === 'route.ts') out.push(relative(APP_DIR, dir).split(sep).join('/'));
  }
  return out.sort();
}

/** The JSON paths (indices as [*]) whose string value, or key, names the excluded pool. */
function namePaths(v: unknown, path = '$'): string[] {
  if (typeof v === 'string') return EXCLUDED_RE.test(v) ? [path] : [];
  if (Array.isArray(v)) return v.flatMap(x => namePaths(x, `${path}[*]`));
  if (v && typeof v === 'object') {
    return Object.entries(v).flatMap(([k, x]) => [...(EXCLUDED_RE.test(k) ? [`${path}.${k} (key)`] : []), ...namePaths(x, `${path}.${k}`)]);
  }
  return [];
}

interface Allowed { path: string; why: string }
interface Case {
  qs?: string;
  params?: Record<string, string>;
  /** The route serves no pool data at all (no seeded name can reach it): only "never names it" is checked. */
  noPoolData?: string;
  allow?: Allowed[];
  /**
   * The route shows an excluded pool's history (heights at or below our tip) but not its realtime work: the excluded
   * pool's work above the tip found in the body, by value (the paths can't tell heights apart). Must be non-empty
   * without the blacklist (the seed reaches it) and empty with it.
   */
  aboveTip?: (body: any) => unknown[];   // eslint-disable-line @typescript-eslint/no-explicit-any
}

// Documented behaviour that names the excluded pool. Keep each entry to the narrowest path, with the code's reason.
// None of these is about template providers: those must stay empty.
const BLOCK_MINER: Allowed = {
  path: '$.blocks[*].mining_pool.name',
  why: 'a block names the pool that mined it (blocks strip; lib/db/postgres.ts R5 has no POOL_BLACKLIST filter)',
};
const STALE_SIBLING: Allowed = {
  path: '$.blocks[*].stale_siblings[*].pool',
  why: 'a stale block at the same height is named by its miner, like the block itself (withStaleSiblings)',
};
const BLOCK_FINDING: Allowed = {
  path: '$.blocks[*].analysis.flags[*].details.offenders[*].pool_name',
  why: 'a block\'s stored analysis findings are served as stored (blocks strip, invalid-coinbase badge)',
};
const STALE_MINER: Allowed = {
  path: '$.episodes[*].facts.stale_block.miner',
  why: 'a stale block names the pool that mined it, like any block: history, not realtime work (finishEpisodes)',
};
const DRILL_MINER = 'every block at h - 1 and h names its miner, stale or not (getDrillBlocks), like the blocks strip';
const COINBASE_TEXT = 'a template\'s coinbase text, decoded as the pool sent it: the control feed\'s coinbase names the '
  + 'pool it pays (another feed\'s raw bytes; filtering them would mean dropping that feed\'s templates)';
const HISTORY: Allowed = {
  path: '$.results[*].mining_notifications[*].pool_name',
  why: 'analysis-data keeps excluded feeds\' templates at mined heights (history for analysis, #162); only templates '
    + 'above the tip are filtered (filterBlacklistedAboveTip)',
};

const LIVE_ONLY = 'POOL_BLACKLIST hides live work only: a mined height (at or below our tip) keeps every pool, for '
  + 'analysis (filterBlacklistedAboveTip); the next height (H + 1) is checked by its own case';
const REFERENCE = 'pool definitions (names, coinbase tags) are reference data, not live work';
const FORKS_HISTORY = 'POOL_BLACKLIST is realtime-only: an excluded pool\'s work at or below our tip is history, '
  + 'shown in Forks (getEpisodes, getDrill, getForkLanes); above the tip it is left out (aboveTip)';
const PROVIDERS_HISTORY = 'template providers are counted per finished height: history, so an excluded feed is counted '
  + 'like any other (the template providers page; Forks groups its tile with its provider, left out while the tip is unknown)';
const CONNECTIONS_HISTORY = 'a feed\'s TCP connection facts over finished heights are history, not live work: every '
  + 'feed is measured like any other (the Connections visual; docs/methodology.md, "Connections")';
const COVERAGE_HISTORY = 'collection coverage is counted per closed height at or below our tip: history, not live '
  + 'work, so every feed is measured like any other (the Collection coverage visual; docs/methodology.md, "Collection coverage")';
const TEMPLATE_TOP_HISTORY = 'decoded template positions 1–15 are read only for closed heights at or below our tip: '
  + 'history, not live work (the Template top visual; docs/methodology.md, "Template positions 1-15")';
const COINBASE_IDENTITY_HISTORY = 'coinbase identity over time keeps an excluded feed\'s history at or below our tip '
  + '(height <= tip and received_at <= tip_time) and leaves out its live/above-tip work (docs/methodology.md, "Coinbase identity")';
const DELIVERY_SPREAD_HISTORY = 'per-connection delivery spread reads only mined Bitcoin heights at or below our tip '
  + '(and fails closed when the tip is unknown): history, not live work (the Delivery spread visual; docs/methodology.md, "Delivery spread")';
const TIP_DISAGREEMENT_HISTORY = 'per-connection tip disagreement is measured at mined heights at or below our tip: '
  + 'history, not live work, so excluded feeds count like any other (the Tip disagreement visual; docs/methodology.md, "Tip disagreement")';
const FORKS_SUMMARY: Allowed[] = [
  { path: '$.episodes[*].pools[*].pool', why: FORKS_HISTORY },
  { path: '$.episodes[*].invalid_coinbase.pools[*].pool', why: FORKS_HISTORY },
  { path: '$.episodes[*].provider_groups[*][*]', why: PROVIDERS_HISTORY },
];
const FORKS_DRILL: Allowed[] = [
  { path: '$.episode.pools[*].pool', why: FORKS_HISTORY },
  { path: '$.episode.invalid_coinbase.pools[*].pool', why: FORKS_HISTORY },
  { path: '$.episode.provider_groups[*][*]', why: PROVIDERS_HISTORY },
  { path: '$.templates[*].pool_name', why: FORKS_HISTORY },
];
// served ids carry a keyed hash of the job id (lib/db/pg-mapping.ts), not the job id
const isAboveTip = (id: string) => {
  const [source, us, suffix] = id.split('-');
  return ABOVE_TIP_JOBS.some(j => templateIdSuffix(source, us, j) === suffix);
};
const aboveTipTemplates = (b: { templates: { id: string }[] }) => b.templates.filter(t => isAboveTip(t.id));
const excludedOn = (parent: string) => (b: { episodes: { parent: string; pools: { pool: string }[] }[] }) =>
  b.episodes.filter(e => e.parent === parent).flatMap(e => e.pools).filter(p => p.pool === EXCLUDED);

let H = 0;          // set in beforeAll
let S = '', U = '', UX = '', UA = '', TXID = '', SITE = '';
let ABOVE_TIP_JOBS: string[] = [];   // the excluded feed's templates at H + 1 on UA (above the tip)

function cases(): Record<string, Case[]> {
  return {
    'analysis-data': [
      { qs: `height=${H}`, allow: [
        HISTORY,
        { path: '$.results[*].blocks[*].miner', why: DRILL_MINER },
        { path: '$.results[*].mining_notifications[*].coinbaseScriptASCII', why: COINBASE_TEXT },
      ] },
      { qs: `height=${H + 1}` },
      { qs: `height=${H - 1}`, allow: [
        HISTORY,
        { path: '$.results[*].previous_block.mining_pool.name', why: BLOCK_MINER.why },
        // the fork chart's arrival markers: getDrillBlocks names every block's miner, as the blocks strip does
        { path: '$.results[*].blocks[*].miner', why: BLOCK_MINER.why },
      ] },
      { qs: 'interesting=true', allow: [
        { path: '$.items[*].analysis.flags[*].details.offenders[*].pool_name', why: BLOCK_FINDING.why },
      ] },
    ],
    // the tip B(H)'s merkle path is both feeds' set at H: a mined height, so its matches are analysis and keep the pool
    // a block's template provider, from the feeds that carried its transaction set (#441): history at mined heights
    'block-providers': [{ qs: `from=${Math.floor(H / 16) * 16}`, allow: [
      { path: '$.blocks[*].pool', why: 'a block names the pool that mined it, like /api/blocks (blocks strip)' },
      { path: '$.blocks[*].feeds[*]',
        why: 'which feeds carried a mined block\'s transaction set is analysis at a height at or below our tip, as in /api/block-template-matches' },
      { path: '$.blocks[*].providers[*].feeds[*]', why: PROVIDERS_HISTORY },
    ] }],
    'block-template-matches': [{ qs: `height=${H}`, allow: [{ path: '$.blocks[*].matches[*].pool',
      why: 'which stored templates a mined block was built from is analysis at a height at or below our tip (filterBlacklistedAboveTip)' }] }],
    // a mined block's coinbase bytes (#478, the Block page's Coinbase card): hex only, no pool field
    'block-coinbase': [{ qs: `height=${H}`, noPoolData: 'the stored coinbase bytes of a mined block, as hex: no pool fields' }],
    'block-pool-first-seen': [{ qs: `height=${H}`, allow: [{ path: '$[*].poolName', why: LIVE_ONLY }] }, { qs: `height=${H + 1}` }],
    'blocks': [
      { qs: 'n=20', allow: [BLOCK_MINER, STALE_SIBLING, BLOCK_FINDING] },
      { qs: `height=${H - 1}&n=6`, allow: [BLOCK_MINER, STALE_SIBLING, BLOCK_FINDING] },
    ],
    // Forks: an excluded pool's work at or below our tip is history and shown; above it, it is left out (getEpisodes)
    'forks': [
      { qs: 'range=all', allow: [STALE_MINER, ...FORKS_SUMMARY], aboveTip: excludedOn(UA) },
      { qs: 'view=providers', allow: [{ path: `$.epochs.${Math.floor(H / 2016)}[*][*]`, why: PROVIDERS_HISTORY }] },
      // a drill-in shows every template in the episode's minutes, each labelled by its parent: the control feed's work
      // on B(H-1) too, and the excluded feed's at H; not its templates at H + 1 inside those minutes
      { qs: `range=all&parent=${U}`, allow: [{ path: '$.templates[*].coinbase_tags', why: COINBASE_TEXT },
        { path: '$.blocks[*].miner', why: DRILL_MINER }, ...FORKS_DRILL,
        { path: '$.episode.invalid_coinbase.pools[*].pool', why: FORKS_HISTORY },
        { path: '$.episode.provider_groups[*][*]', why: PROVIDERS_HISTORY }], aboveTip: aboveTipTemplates },
      { qs: `range=all&parent=${S}`, allow: [{ path: '$.templates[*].coinbase_tags', why: COINBASE_TEXT },
        { path: '$.blocks[*].miner', why: DRILL_MINER }, { path: '$.episode.facts.stale_block.miner', why: STALE_MINER.why },
        ...FORKS_DRILL] },
    ],
    // the Forks rows' timeline, by the same rule: at H (our tip) the excluded feed's lane shows; at H + 1 its lane
    // stays out, while blocks at H (our mined tip, height - 1) keep their historical template-provider credit (#463)
    'forks/timeline': [
      { qs: `height=${H}`, allow: [{ path: '$.blocks[*].miner', why: DRILL_MINER },
        { path: '$.lanes[*].pool', why: FORKS_HISTORY }] },
      { qs: `height=${H + 1}`, allow: [
        { path: '$.blocks[*].credit.feeds[*]', why: 'which feeds carried the mined block at H (height - 1 <= tip) is history, as in /api/block-providers' },
        { path: '$.blocks[*].credit.providers[*].feeds[*]', why: PROVIDERS_HISTORY },
      ], aboveTip: (b: { lanes: { pool: string }[] }) => b.lanes.filter(l => l.pool === EXCLUDED) },
    ],
    // one height's digest: at our tip the excluded pool is history like in the other analysis routes; at H + 1 (the
    // work being handed out now) its feed is in nothing, the baseline of the heights before included
    'height-digest': [
      { qs: `height=${H}`, allow: [
        { path: '$.feeds[*].feed', why: LIVE_ONLY },
        { path: '$.pairs[*].feeds[*]', why: LIVE_ONLY },
        { path: '$.parents[*].names[*]', why: FORKS_HISTORY },
        { path: '$.parents[*].pool', why: STALE_MINER.why },
        { path: '$.block.findings[*].pools[*].pool', why: BLOCK_FINDING.why },
        { path: '$.block.match.feeds[*].feed',
          why: 'which stored templates a mined block was built from is analysis at a height at or below our tip, as in /api/block-template-matches' },
        { path: '$.forks.episodes[*].feeds[*]', why: FORKS_HISTORY },
        { path: '$.departures[*].values[*]', why: `${LIVE_ONLY}; ${COINBASE_TEXT}` },
      ] },
      { qs: `height=${H + 1}`, aboveTip: (b: { feeds: { feed: string }[]; parents: { names: string[] }[]; forks: { episodes: { feeds: string[] }[] } | null }) => [
        ...b.feeds.filter(f => f.feed === EXCLUDED), ...b.parents.filter(p => p.names.includes(EXCLUDED)),
        ...(b.forks?.episodes ?? []).filter(e => e.feeds.includes(EXCLUDED))] },
    ],
    // share of blocks per feed (#446): the live table's feeds only, so an excluded feed is left out of `feeds`; the pools
    // a feed's templates pay are named, like the blocks they mined
    'coinbase-identity': [{
      qs: `from=${(Math.floor(Date.now() / 1000) - 3600) * 1000}&to=${(Math.floor(Date.now() / 1000) + 60) * 1000}&buckets=12`,
      allow: [
        { path: '$.feeds[*].feed', why: COINBASE_IDENTITY_HISTORY },
        { path: '$.feeds[*].identities[*]', why: COINBASE_IDENTITY_HISTORY },
        { path: '$.feeds[*].connections[*].segments[*].identity', why: COINBASE_IDENTITY_HISTORY },
      ],
      // replica 'b' of EXCLUDED only has a template at H + 1 (above our tip): present without blacklist, absent with it
      aboveTip: (b: { feeds?: { feed: string; connections: { replica: string }[] }[] }) =>
        (b.feeds ?? [])
          .filter(f => f.feed === EXCLUDED)
          .flatMap(f => f.connections)
          .filter(c => c.replica === 'b'),
    }],
    'connections': [{ allow: [{ path: '$.feeds[*].pool', why: CONNECTIONS_HISTORY }, { path: '$.feeds[*].shared_with[*]', why: CONNECTIONS_HISTORY }] }],
    // collection coverage per feed (#147): counted per closed height at or below our tip, history like template providers
    'coverage': [{ qs: 'range=all', allow: [{ path: '$.feeds[*].feed', why: COVERAGE_HISTORY }] }],
    // per-connection delivery spread (#233): mined Bitcoin heights <= tip only (seed has 1 direct conn <= tip and 2nd
    // conn only at H + 1, so EXCLUDED appears only in single_connection_feeds and never from above-tip work)
    'delivery-spread': [{ qs: 'n=24', allow: [{ path: '$.single_connection_feeds[*].pool', why: DELIVERY_SPREAD_HISTORY }] }],
    'feed-shares': [{}],
    // fee revenue per template provider: counted per finished height, history like the template providers page
    'fee-revenue': [{ allow: [
      { path: '$.providers[*].feeds[*]', why: PROVIDERS_HISTORY }, { path: '$.providers[*].pools[*]', why: PROVIDERS_HISTORY },
    ] }],
    // the height page's template table: full templates, so the excluded pool is left out at every height (#301)
    'mining-notify': [{ qs: `height=${H}` }, { qs: `height=${H + 1}` }, { qs: `height=${H}&connections=all` }],
    // off-mempool share per active-chain block (#328): mined blocks and their template providers are history
    'off-mempool': [
      { qs: 'range=all', allow: [
        { path: '$.rows[*][*]', why: BLOCK_MINER.why },
        { path: '$.providers[*].pools[*]', why: PROVIDERS_HISTORY },
      ] },
      { qs: `height=${H}`, noPoolData: 'transaction positions inside one block: no pool fields' },
    ],
    // the coinbase output labels' address map (#344): an excluded pool's name never labels live work
    'pool-addresses': [{}],
    'pools': [{ allow: [
      { path: '$[*].name', why: REFERENCE }, { path: '$[*].tag', why: REFERENCE }, { path: '$[*].tags[*]', why: REFERENCE },
    ] }],
    'realtime-prefill': [
      {},
      // another connection's distinct work (#321): by value, the excluded feed's second connection is never served
      { qs: 'connections=all', aboveTip: (b: { connections?: { template?: { pool_name?: string } }[] }) =>
        (b.connections ?? []).filter(c => c.template?.pool_name === EXCLUDED) },
    ],
    // reported hashrate (#478): per feed of a fixed checked-in map (lib/reportedHashrate.ts FEED_URLS), which no seeded
    // feed is in; an excluded feed in the map would be left out (feedSeries, hidden)
    'reported-hashrate': [{ noPoolData: 'only the feeds of a checked-in map, none of them seeded' }],
    'runtime-config': [{ noPoolData: 'configuration only (stream endpoint, flags)' }],
    'stale-blocks': [{ qs: 'n=20', allow: [
      { path: '$.stale_blocks[*].mining_pool.name', why: 'a stale block names the pool that mined it, like a block' },
      { path: '$.stale_blocks[*].templates[*].pool',
        why: 'templates on a stale block below the tip are history and stay (stale-blocks route; filterBlacklistedAboveTip)' },
    ] }],
    'stream': [
      { allow: [{ path: '$[*].data.mining_pool.name', why: 'a block event names the pool that mined it, like /api/blocks' }] },
      // another connection's distinct work (#321): by value, the excluded feed's second connection is never sent
      { qs: 'connections=all', allow: [{ path: '$[*].data.mining_pool.name', why: 'a block event names the pool that mined it, like /api/blocks' }],
        aboveTip: (b: { type?: string; data?: { pool_name?: string } }[]) =>
          b.filter(m => m.type === 'connection_template' && m.data?.pool_name === EXCLUDED) },
      // lightweight divergence summary (#356): never mentions the excluded pool
      { qs: 'connections=summary', allow: [{ path: '$[*].data.mining_pool.name', why: 'a block event names the pool that mined it, like /api/blocks' }],
        aboveTip: (b: { type?: string; pool_name?: string }[]) =>
          b.filter(m => m.type === 'connection_divergence' && m.pool_name === EXCLUDED) },
    ],
    'template-providers': [{ qs: 'range=all', allow: ['columns', 'pies'].flatMap(k => ['pools', 'payers', 'feeds'].map(f => (
      { path: `$.${k}[*].groups[*].${f}[*]`, why: PROVIDERS_HISTORY }))) }],
    // the counts behind the providers, for the tip's epoch (the seeded one): history too, so every pool is counted
    'template-providers/evidence': [{ qs: `epoch=${Math.floor(H / 2016)}`, allow: [
      '$.nodes[*].feed', '$.nodes[*].pool', '$.providers[*].feeds[*]', '$.providers[*].payers[*]', '$.providers[*].block_pools[*].pool',
    ].map(path => ({ path, why: PROVIDERS_HISTORY })) }],
    // per-feed template-top positions 1-15 (#334): closed heights <= tip only, history like template providers
    'template-top': [{ qs: 'range=36', allow: [{ path: '$.feeds[*].feed', why: TEMPLATE_TOP_HISTORY }] }],
    // per-connection tip disagreement over mined heights <= tip: history, never above the tip (and fails closed when tip is unknown)
    'tip-disagreement': [{ allow: [{ path: '$.pools[*].pool', why: TIP_DISAGREEMENT_HISTORY }] }],
    'tx': [{ qs: `txids=${TXID}`, noPoolData: 'mempool transactions: no pool fields' }],
    'tx/[txid]': [{ params: { txid: TXID }, noPoolData: 'mempool transactions: no pool fields' }],
    'unknown-parents': [{ qs: 'range=all', allow: [STALE_MINER, ...FORKS_SUMMARY], aboveTip: excludedOn(UA) }],
    // rolled version-bit classes per pool per epoch (#323): public on-chain mined blocks from blocks_best, history only
    'version-bits': [{ qs: 'range=all', allow: [{ path: '$.epochs[*].pools[*].pool', why: BLOCK_MINER.why }] }],
  };
}

/**
 * Live stream messages the mocked RabbitMQ delivers: both feeds' templates, a block event by each pool, then an end
 * marker. With `connections`, both feeds' first and second connections, the second with work of its own.
 */
function streamMessages(connections = false): unknown[] {
  const t = (pool: string, job: string, replica?: string) => ({
    id: `${pool}-${job}`, height: H + 1, pool_name: pool, job_id: job, coinbase1: '01', coinbase2: '02', merkle_branches: [],
    version: '20000000', prev_hash: '00'.repeat(32), timestamp: (BigInt(Date.now()) * BigInt(1_000_000)).toString(16),
    nbits: '1d00ffff', ntime: replica === 'b' ? '66000001' : '66000000', clean_jobs: true, extranonce1: 'aabbccdd',
    extranonce2_length: 4, ...(replica ? { site: SITE, replica } : {}),
  });
  const block = (pool: string, height: number) => ({ type: 'block', id: `b-${height}`, timestamp: new Date().toISOString(),
    data: { hash: '00'.repeat(32), height, timestamp: new Date().toISOString(), mining_pool: { id: 1, name: pool }, analysis: {} } });
  if (connections) {
    return [t(EXCLUDED, 'x1', 'a'), t(CONTROL, 'y1', 'a'), t(EXCLUDED, 'x2', 'b'), t(CONTROL, 'y2', 'b'),
      block(EXCLUDED, H + 1), block(CONTROL, H + 2)];
  }
  return [t(EXCLUDED, 'x1'), t(CONTROL, 'y1'), block(EXCLUDED, H + 1), block(CONTROL, H + 2), { type: 'end-of-test' }];
}

async function callStream(qs?: string): Promise<{ status: number; text: string; body: unknown }> {
  const connections = qs === 'connections=all' || qs === 'connections=summary';
  const extraType = qs === 'connections=summary' ? '"connection_divergence"' : '"connection_template"';
  let onMessage: ((msg: { content: Buffer } | null) => void) | undefined;
  const channel = {
    assertQueue: vi.fn(async () => ({ queue: 'q' })), bindQueue: vi.fn(async () => {}),
    consume: vi.fn(async (_q: string, cb: typeof onMessage) => { onMessage = cb; return { consumerTag: 't' }; }),
    ack: vi.fn(), cancel: vi.fn(async () => {}), deleteQueue: vi.fn(async () => {}), close: vi.fn(async () => {}),
  };
  vi.doMock('../rabbitmq', () => ({
    RABBITMQ_EXCHANGES: ['x'],
    createRabbitmqChannel: vi.fn(async () => ({ channel, connection: { close: vi.fn(async () => {}) } })),
  }));
  try {
    // ?connections=all / ?connections=summary judge another connection's template 10 s after it arrived (and not in
    // the first 10 s after the consumer started): the clock is moved, the hub's timers run for real.
    const start = Date.now();
    if (connections) vi.useFakeTimers({ toFake: ['Date'], now: start });
    const { GET } = await import('../../app/api/stream/route');
    const abort = new AbortController();
    const res = await GET(new NextRequest(`http://localhost/api/stream${qs ? `?${qs}` : ''}`, { signal: abort.signal }));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);   // the connection message; the consumer is set up by now
    if (connections) vi.setSystemTime(start + 11_000);
    for (const m of streamMessages(connections)) onMessage!({ content: Buffer.from(JSON.stringify(m)) });
    if (connections) {
      vi.setSystemTime(start + 22_000);
      // the control feed's second connection: its letter comes from the sources table (read in the background)
      const deadline = performance.now() + 15_000;
      const controlExtra = () => text.split('\n\n').some(l => l.includes(extraType) && l.includes(CONTROL));
      let pending = reader.read();
      while (!controlExtra() && performance.now() < deadline) {
        const r = await Promise.race([pending, new Promise<null>(ok => setTimeout(() => ok(null), 200))]);
        if (r) { text += decoder.decode(r.value); pending = reader.read(); }
      }
      onMessage!({ content: Buffer.from(JSON.stringify({ type: 'end-of-test' })) });
      while (!text.includes('end-of-test')) {
        const r = await pending;
        text += decoder.decode(r.value);
        pending = reader.read();
      }
    } else {
      while (!text.includes('end-of-test')) text += decoder.decode((await reader.read()).value);
    }
    abort.abort();
    const body = text.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    return { status: res.status, text, body };
  } finally {
    vi.useRealTimers();
    vi.doUnmock('../rabbitmq');
  }
}

/** One route, loaded fresh (the blacklist, flags and route caches are read at import) with this blacklist. */
async function call(route: string, c: Case, blacklist: string): Promise<{ status: number; text: string; body: unknown }> {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  for (const k of ['__templateSetEpochs', '__templateProvidersSummary', '__forksSummaries', '__forksCardBlocks', '__forkLanes', '__heightDigest', '__providersEvidence', '__blockProviders', '__feedShares', '__offMempool', '__coverage', '__coverageFeedBounds', '__templateTop', '__versionBits', '__versionBitsEpochs', '__coinbaseIdentity', '__deliverySpread', '__connections', '__feeRevenue', '__tipDisagreement']) delete g[k];
  Object.assign(process.env, {
    PG_HOST: env.PG_TEST_HOST, PG_PORT: env.PG_TEST_PORT ?? '5432', PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
    PG_USER: env.PG_TEST_USER, PG_PASSWORD: env.PG_TEST_PASSWORD, PG_SSLMODE: 'disable',
    POOL_BLACKLIST: blacklist, ENABLE_HISTORICAL_DATA: 'true', EXTRANONCE1_MASK_KEY: 'exclusion-test-key',
  });
  try {
    if (route === 'stream') return await callStream(c.qs);
    const file = pathToFileURL(join(API_DIR, route, 'route.ts')).href;
    const m = await import(/* @vite-ignore */ file);
    const req = new NextRequest(`http://localhost/api/${route}${c.qs ? `?${c.qs}` : ''}`);
    const res: Response = await m.GET(req, { params: Promise.resolve(c.params ?? {}) });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* not JSON: the text check below still applies */ }
    return { status: res.status, text, body };
  } finally {
    const pg = (global as unknown as { stratumPgPool?: { end(): Promise<void> } });
    await pg.stratumPgPool?.end();
    delete pg.stratumPgPool;
  }
}

interface NonApiCase {
  params?: Record<string, string | string[]>;
  /** Static text or card with no pool data at all: only "never names excluded pool" is checked. */
  noPoolData?: string;
  /** Documented reason why the excluded pool may appear in this non-API text/image response (history at or below tip). */
  allowText?: string;
  /** True for opengraph-image / twitter-image routes (mocks next/og ImageResponse to extract all rendered text). */
  ogImage?: boolean;
  /** Check by substring/pattern that above-tip work of the excluded pool is present without blacklist and absent with it. */
  aboveTipText?: (text: string) => boolean;
}

function nonApiCases(): Record<string, NonApiCase[]> {
  const ogForksLatest: NonApiCase[] = [{ ogImage: true, noPoolData: 'aggregate counts by episode kind only, no pool names' }];
  const ogForksHeight: NonApiCase[] = [
    { ogImage: true, params: { height: String(H) }, allowText: FORKS_HISTORY },
    { ogImage: true, params: { height: String(H + 1) } },
  ];
  const ogForksKind: NonApiCase[] = [
    { ogImage: true, params: { height: String(H), kind: 'race' }, allowText: FORKS_HISTORY },
    { ogImage: true, params: { height: String(H + 1), kind: 'never-appeared' } },
  ];
  const ogProviders: NonApiCase[] = [{ ogImage: true, allowText: PROVIDERS_HISTORY }];
  const ogProvidersHeight: NonApiCase[] = [{ ogImage: true, params: { height: String(H) }, allowText: PROVIDERS_HISTORY }];
  // Recent forks table row for H + 1 (UA): 2 feeds without blacklist, drops to 1 feed with blacklist
  const hPlus1TwoFeeds = new RegExp(`\\|\\s*${(H + 1).toLocaleString('en-US')}\\s*\\|[^\\n]*\\|\\s*2\\s*\\|`);
  return {
    'llms.txt': [{ noPoolData: 'static agent guide, no pool data' }],
    'llms/guide': [{ noPoolData: 'static reference index, no pool data' }],
    'llms/guide/[section]': [{ params: { section: 'all' }, noPoolData: 'static reference text, no pool data' }],
    'llms/height/[height]': [
      { params: { height: String(H) }, allowText: LIVE_ONLY },
      { params: { height: String(H + 1) } },
    ],
    'llms/forks': [{ allowText: FORKS_HISTORY, aboveTipText: t => hPlus1TwoFeeds.test(t) }],
    'llms/forks/[...path]': [
      { params: { path: [String(H)] }, allowText: FORKS_HISTORY },
      { params: { path: [String(H + 1)] } },
    ],
    'llms/providers': [{ allowText: PROVIDERS_HISTORY }],
    'forks/opengraph-image': ogForksLatest,
    'forks/twitter-image': ogForksLatest,
    'forks/[height]/opengraph-image': ogForksHeight,
    'forks/[height]/twitter-image': ogForksHeight,
    'forks/[height]/[kind]/opengraph-image': ogForksKind,
    'forks/[height]/[kind]/twitter-image': ogForksKind,
    'providers/opengraph-image': ogProviders,
    'providers/twitter-image': ogProviders,
    'providers/[height]/opengraph-image': ogProvidersHeight,
    'providers/[height]/twitter-image': ogProvidersHeight,
  };
}

/** Recursively extract visible text from a React element tree rendered into ImageResponse. */
function elementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(elementText).filter(Boolean).join(' ');
  if (node && typeof node === 'object') {
    const el = node as { type?: unknown; props?: { children?: unknown } };
    if (typeof el.type === 'function') return elementText((el.type as (p: unknown) => unknown)(el.props ?? {}));
    if (el.props) return elementText(el.props.children);
  }
  return '';
}

async function callNonApi(route: string, c: NonApiCase, blacklist: string): Promise<{ status: number; text: string }> {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  for (const k of ['__templateSetEpochs', '__templateProvidersSummary', '__forksSummaries', '__forksCardBlocks', '__forkLanes', '__heightDigest', '__providersEvidence', '__blockProviders', '__feedShares', '__offMempool', '__coverage', '__coverageFeedBounds', '__templateTop', '__versionBits', '__versionBitsEpochs', '__coinbaseIdentity', '__deliverySpread']) delete g[k];
  Object.assign(process.env, {
    PG_HOST: env.PG_TEST_HOST, PG_PORT: env.PG_TEST_PORT ?? '5432', PG_DATABASE: env.PG_TEST_DATABASE ?? 'stratum',
    PG_USER: env.PG_TEST_USER, PG_PASSWORD: env.PG_TEST_PASSWORD, PG_SSLMODE: 'disable',
    POOL_BLACKLIST: blacklist, ENABLE_HISTORICAL_DATA: 'true', EXTRANONCE1_MASK_KEY: 'exclusion-test-key',
    SITE_URL: 'http://localhost',
  });
  if (c.ogImage) {
    vi.doMock('next/og', () => ({
      ImageResponse: class {
        constructor(el: unknown, init?: ResponseInit) {
          return new Response(elementText(el), { status: init?.status ?? 200, headers: { 'Content-Type': 'text/plain' } });
        }
      },
    }));
  }
  try {
    const file = pathToFileURL(join(APP_DIR, route, 'route.ts')).href;
    const m = await import(/* @vite-ignore */ file);
    const req = new NextRequest(`http://localhost/${route}`);
    const res: Response = await m.GET(req, { params: Promise.resolve(c.params ?? {}) });
    return { status: res.status, text: await res.text() };
  } finally {
    if (c.ogImage) vi.doUnmock('next/og');
    const pg = (global as unknown as { stratumPgPool?: { end(): Promise<void> } });
    await pg.stratumPgPool?.end();
    delete pg.stratumPgPool;
  }
}

describe('POOL_BLACKLIST exclusion invariant: route discovery', () => {
  it('finds the routes under app/api', () => {
    expect(discoverRoutes()).toEqual(expect.arrayContaining(['blocks', 'forks', 'template-providers', 'tx/[txid]']));
  });
  it('every route has a case here, and every case a route', () => {
    expect(Object.keys(cases()).sort()).toEqual(discoverRoutes());
  });
  it('every non-API route under app/ has a case here, and every case a route', () => {
    expect(Object.keys(nonApiCases()).sort()).toEqual(discoverNonApiRoutes());
  });
});

describe.skipIf(!enabled)('POOL_BLACKLIST exclusion invariant (every API route, real database)', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const E = 5_500 + (run % 400);                 // above every other suite's epochs (pgTemplateProviders: 4,900 +)
  H = E * 2016 + 100;
  const ID = 970_000 + (run % 1000) * 10;
  const [PX, PY] = [ID + 1, ID + 2];
  const NOW = Math.floor(Date.now() / 1000);
  const BITS = 0x1d00ffff;
  const r3 = run.toString(16).padStart(6, '0');
  const hash = (k: string) => '000000000000' + r3 + k.repeat(19) + 'ffffffff';   // display order; meets BITS read this way only
  const [B2, B1, B0] = [hash('b2'), hash('b1'), hash('b0')];
  S = hash('5e'); U = hash('3a'); UX = hash('3b'); UA = hash('3c');
  TXID = 'ee'.repeat(32);
  SITE = `zz-excl-${run}`;
  const tagHex = Buffer.from(`/${EXCLUDED}/`).toString('hex');
  const cb1 = (tag = '') => '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff'
    + (4 + tag.length / 2 + 8).toString(16).padStart(2, '0') + '0340420f' + tag;
  const CB2 = 'ffffffff0100f2052a01000000016a00000000';
  let admin: Client;
  const sid: Record<string, number> = {};
  const sidB: Record<string, number> = {};

  const block = (h: string, height: number, at: number, pool: number, o: { analysis?: object } = {}) => admin.query(
    `INSERT INTO blocks (block_hash, height, block_time, seen_at, coinbase_script_sig, pool_id, mining_pool, analysis, bits)
     VALUES (decode($1, 'hex'), $2, to_timestamp($3), to_timestamp($3), '\\x00', $4, $5::jsonb, $6::jsonb, $7)`,
    [h, height, at, pool, JSON.stringify({ id: pool, name: pool === PX ? EXCLUDED : CONTROL }), JSON.stringify(o.analysis ?? {}), BITS]);
  let job = 0;
  const tpl = (feed: string, height: number, at: number, parent: string, o: { cb1?: string; branch?: string; source?: number } = {}) => admin.query(
    `INSERT INTO templates (received_at, source_id, height, job_id, prev_hash, coinbase1, coinbase2, merkle_branches,
                            version, nbits, ntime, clean_jobs, extranonce1, extranonce2_length)
     VALUES (to_timestamp($1::float8), $2, $3, $4, stratum_prev_hash_to_block_hash(decode($5, 'hex')), decode($6, 'hex'),
             decode($7, 'hex'), decode($8, 'hex'), 536870912, $9, $10, true, decode('c0ffee01', 'hex'), 4)`,
    [at, o.source ?? sid[feed], height, `j${++job}`, parent, o.cb1 ?? cb1(), CB2, o.branch ?? '11'.repeat(32), BITS, 1_790_000_000 + job]);

  async function cleanup() {
    const hs = [U, UX, UA, S];
    await admin.query(`DELETE FROM unknown_parent_pools WHERE prev_hash = ANY (SELECT stratum_prev_hash_to_block_hash(decode(h, 'hex')) FROM unnest($1::text[]) h)`, [hs]);
    await admin.query(`DELETE FROM stale_parent_pools WHERE prev_hash = ANY (SELECT stratum_prev_hash_to_block_hash(decode(h, 'hex')) FROM unnest($1::text[]) h)`, [hs]);
    for (const t of ['template_set_pairs', 'template_set_feeds', 'template_set_heights', 'template_decodes', 'template_decode_heights']) {
      await admin.query(`DELETE FROM ${t} WHERE height BETWEEN $1 AND $2`, [E * 2016, E * 2016 + 2015]);
    }
    await admin.query(`DELETE FROM templates WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [SITE]);
    await admin.query(`DELETE FROM ingest_events WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [SITE]);
    await admin.query(`DELETE FROM sources WHERE site = $1`, [SITE]);
    await admin.query(`DELETE FROM stale_blocks WHERE block_hash = decode($1, 'hex')`, [S]);
    await admin.query(`DELETE FROM mempool_blocks WHERE height BETWEEN $1 AND $2`, [H - 2, H + 1]);
    await admin.query(`DELETE FROM blocks WHERE height BETWEEN $1 AND $2`, [H - 2, H + 1]);
    await admin.query(`DELETE FROM pools WHERE id IN ($1, $2)`, [PX, PY]);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock($1)', [TIP_LOCK]);   // released when admin disconnects (afterAll)
    await cleanup();
    for (const [id, name] of [[PX, EXCLUDED], [PY, CONTROL]] as const) {
      await admin.query(`INSERT INTO pools (id, name, tags, addresses, definition) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [id, name, [`/${name}/`], [`seed-payout-${id}`], JSON.stringify({ id, name, tag: `/${name}/` })]);
    }
    for (const feed of [EXCLUDED, CONTROL]) {
      sid[feed] = (await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, 'a') RETURNING id`, [feed, SITE])).rows[0].id;
      // a second connection: the live stream's ?connections=all case labels it 'b'; its one template (below) is work of
      // its own for the pre-fill's ?connections=all
      sidB[feed] = (await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, 'b') RETURNING id`, [feed, SITE])).rows[0].id;
    }
    // one TCP connection snapshot per feed, both on the same (documentation) address: /api/connections lists each feed and,
    // in shared_with, the other
    for (const feed of [EXCLUDED, CONTROL]) {
      await admin.query(`INSERT INTO ingest_events (source_id, kind, started_at, ended_at, templates, detail)
        VALUES ($1, 'tcp', now() - interval '20 minutes', now() - interval '20 minutes', 0, $2::jsonb)`,
        [sid[feed], JSON.stringify({ phase: 'connect', remote_addr: '192.0.2.10:3333', connect_ms: 12,
          tcp_info: { rtt: 5000, rttvar: 1000, min_rtt: 4800, snd_wscale: 7, options: 7, segs_out: 3 } })]);
    }
    // the chain: the tip B(H) arrived two minutes ago (recent: the realtime pre-fill reads H and H + 1)
    const offenders = [EXCLUDED, CONTROL].map(p => ({ pool_name: p, total_sats: 330_000_000, subsidy_sats: 312_500_000 }));
    await block(B2, H - 2, NOW - 1800, PX);
    await block(B1, H - 1, NOW - 1200, PY);
    await block(B0, H, NOW - 120, PY,
      { analysis: { flags: [{ key: 'invalid_coinbase_no_merkle', icon: 'error', details: { offenders } }] } });
    // its coinbase merkle path: the one branch both feeds' templates at H carry (block_template_matches)
    await admin.query(`UPDATE blocks SET merkle_branches = decode($2, 'hex') WHERE block_hash = decode($1, 'hex')`, [B0, '11'.repeat(32)]);
    // recorder row for B2 (mined by EXCLUDED): /api/off-mempool starts at recordFrom and includes B2..B0
    await admin.query(
      `INSERT INTO mempool_blocks (seen_at, block_hash, height, event, tx_count, from_mempool, off_mempool, off_mempool_checked)
       VALUES (to_timestamp($1), hash_from_display($2), $3, 'connect', 101, 99, 1, true)`,
      [NOW - 1800, B2, H - 2],
    );
    // S: a stale block at H - 1 mined by the excluded pool
    await admin.query(
      `INSERT INTO stale_blocks (block_hash, height, prev_hash, version, block_time, bits, nonce, merkle_root,
                                 chaintip_status, last_status, tip_hash, fork_height, first_seen, mining_pool)
       VALUES (decode($1, 'hex'), $2, decode($3, 'hex'), 1, to_timestamp($4), $5, 1, '\\x00', 'valid-fork',
               'valid-fork', decode($1, 'hex'), $2 - 1, to_timestamp($4), $6::jsonb)`,
      [S, H - 1, B2, NOW - 1190, BITS, JSON.stringify({ id: PX, name: EXCLUDED })]);
    // templates at H - 1 (on B(H-2)), at H (on B(H-1), S, U, UX) and at H + 1 (on the tip)
    for (const feed of [EXCLUDED, CONTROL]) await tpl(feed, H - 1, NOW - 1500, B2);
    await tpl(EXCLUDED, H, NOW - 1150, B1);
    await tpl(CONTROL, H, NOW - 1140, B1, { cb1: cb1(tagHex) });            // the control feed pays the excluded pool
    await tpl(CONTROL, H, NOW - 1100, B1, { cb1: cb1(tagHex), branch: '22'.repeat(32) });
    // Earliest template on sidB[CONTROL] carries tagHex so hourly first() deterministically observes the identity
    await tpl(CONTROL, H, NOW - 1140, B1, { cb1: cb1(tagHex), source: sidB[CONTROL] });
    for (const feed of [EXCLUDED, CONTROL]) {
      await tpl(feed, H, NOW - 1180, S);
      await tpl(feed, H, NOW - 1000, U);
      await tpl(feed, H, NOW - 990, U, { branch: '33'.repeat(32) });
    }
    await tpl(EXCLUDED, H, NOW - 900, UX);
    for (const feed of [EXCLUDED, CONTROL]) await tpl(feed, H + 1, NOW - 60, B0);
    for (const feed of [EXCLUDED, CONTROL]) await tpl(feed, H + 1, NOW - 50, B0, { branch: '44'.repeat(32), source: sidB[feed] });
    // UA: an unknown parent at H, worked on at H + 1 (above the tip): the excluded feed's work there is realtime, one
    // template of it inside U's drill-in minutes
    ABOVE_TIP_JOBS = [];
    await tpl(EXCLUDED, H + 1, NOW - 995, UA); ABOVE_TIP_JOBS.push(`j${job}`);
    await tpl(CONTROL, H + 1, NOW - 50, UA);
    await tpl(EXCLUDED, H + 1, NOW - 45, UA); ABOVE_TIP_JOBS.push(`j${job}`);
    // the forks summaries, as the backend writes them
    await admin.query(
      `SELECT unknown_parent_pools_refresh(x.prev_hash, x.heights, x.t_from, x.t_to)
         FROM (SELECT prev_hash, array_agg(DISTINCT height) AS heights, min(received_at) AS t_from, max(received_at) AS t_to
                 FROM templates WHERE prev_hash = ANY (SELECT stratum_prev_hash_to_block_hash(decode(h, 'hex')) FROM unnest($1::text[]) h)
                GROUP BY prev_hash) x`, [[U, UX, UA]]);
    await admin.query(
      `SELECT stale_parent_pools_refresh(s.block_hash, s.height + 1, w.w_from, w.w_to)
         FROM stale_blocks s CROSS JOIN LATERAL template_height_windows(s.height + 1, s.height + 1) w
        WHERE s.block_hash = decode($1, 'hex')`, [S]);
    // transaction-set counts (template providers): the control feed's templates pay both pools; they share sets with
    // the excluded feed
    const T = NOW - 1000;
    for (const h of [H - 1, H]) {
      await admin.query(`INSERT INTO template_set_heights (height, templates) VALUES ($1, 30)`, [h]);
      // with a coinbase value at the block (fee revenue), and four other feeds of their own (unidentified payers), so
      // the block has the five providers fee revenue needs
      for (const [feed, pool, sets] of [[EXCLUDED, PX, 10], [CONTROL, PY, 10], [CONTROL, PX, 5],
        ...['FeeA', 'FeeB', 'FeeC', 'FeeD'].map(f => [`${f}-${SITE}`, null, 10] as const)] as const) {
        await admin.query(
          `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received,
                                           value_at_block, value_at_block_received)
           VALUES ($1, $2, $3, $4, $4, to_timestamp($5), to_timestamp($5), 312500000 + $4 * 1000, to_timestamp($5))`,
          [h, feed, pool, sets, T]);
      }
      // a < b in (feed, pool_id) order: ControlPoolY < ExcludedPoolX
      for (const [fa, pa, fb, pb, shared] of [[CONTROL, PY, EXCLUDED, PX, 8], [CONTROL, PX, EXCLUDED, PX, 5], [CONTROL, PX, CONTROL, PY, 4]] as const) {
        await admin.query(`INSERT INTO template_set_pairs (height, feed_a, pool_a, feed_b, pool_b, shared) VALUES ($1, $2, $3, $4, $5, $6)`,
          [h, fa, pa, fb, pb, shared]);
      }
    }
    // decoded template positions 1-15 at closed height H (matching both feeds' templates on B1): /api/template-top
    await admin.query(`INSERT INTO template_decode_heights (height, templates, sets) VALUES ($1, 3, 2)`, [H]);
    for (const [br, at] of [['11'.repeat(32), NOW - 1150], ['22'.repeat(32), NOW - 1100]] as const) {
      await admin.query(
        `INSERT INTO template_decodes (height, prev_hash, branches, branch_count, received_at, templates, candidates, verified_to, txids)
         VALUES ($1, stratum_prev_hash_to_block_hash(decode($2, 'hex')), decode($3, 'hex'), 1, to_timestamp($4), 1, 10, 1, decode($3, 'hex'))`,
        [H, B1, br, at],
      );
    }
  }, 120_000);                                   // may wait for another suite's tip lock

  afterAll(async () => {
    if (!admin) return;
    await cleanup();
    await admin.end();
  });

  const all = () => Object.entries(cases()).flatMap(([route, cs]) => cs.map(c => ({ route, c })));

  it('covers every route with at least one case', () => {
    expect(all().length).toBeGreaterThanOrEqual(discoverRoutes().length);
  });

  it('/api/realtime-prefill?connections=all with the blacklist still serves the control feed\'s second connection', async () => {
    const shut = await call('realtime-prefill', { qs: 'connections=all' }, EXCLUDED);
    const b = shut.body as { connections: { connection: string; template: { pool_name: string } }[] };
    expect(b.connections.map(c => [c.connection, c.template.pool_name])).toEqual([['b', CONTROL]]);
  }, 60_000);

  it('/api/stream?connections=all with the blacklist still sends the control feed\'s second connection, as b', async () => {
    const shut = await call('stream', { qs: 'connections=all' }, EXCLUDED);
    const extras = (shut.body as { type?: string; connection?: string; data?: { pool_name?: string } }[])
      .filter(m => m.type === 'connection_template');
    expect(extras.map(m => [m.connection, m.data?.pool_name])).toEqual([['b', CONTROL]]);
  }, 60_000);

  it('/api/stream?connections=summary with the blacklist still sends the control feed\'s divergence for b', async () => {
    const shut = await call('stream', { qs: 'connections=summary' }, EXCLUDED);
    const divs = (shut.body as { type?: string; pool_name?: string; entries?: { connection: string }[] }[])
      .filter(m => m.type === 'connection_divergence');
    expect(divs.map(m => [m.pool_name, m.entries?.map(e => e.connection)])).toEqual([[CONTROL, ['b']]]);
  }, 60_000);

  it('/api/feed-shares redacts an excluded pool from both feeds[].pool and foreign_episodes on non-excluded feeds', async () => {
    const proxyFeed = `ProxyShown-${SITE}`;
    const bleedFeed = `BleedShown-${SITE}`;
    const T = NOW - 1000;
    try {
      await admin.query(
        `INSERT INTO template_set_feeds (height, feed, pool_id, sets, templates, first_received, last_received)
         -- Shown proxy feed whose usual pool IS the excluded pool PX
         SELECT h, $1::text, $3::int, 10, 10, to_timestamp($5::double precision), to_timestamp($5::double precision)
           FROM generate_series($6::int - 299, $6::int) h
         UNION ALL
         -- Shown feed with an established epoch (>= 144 heights in E-1, inherited by E) paying PY plus a foreign episode paying PX
         SELECT h, $2::text, $4::int, 10, 10, to_timestamp($5::double precision), to_timestamp($5::double precision)
           FROM generate_series($6::int - 299, $6::int) h
         UNION ALL
         SELECT h, $2::text, $3::int, 5, 5, to_timestamp($5::double precision), to_timestamp($5::double precision)
           FROM generate_series($6::int - 10, $6::int - 9) h`,
        [proxyFeed, bleedFeed, PX, PY, T, H],
      );
      const open = await call('feed-shares', {}, '');
      expect(open.status).toBe(200);
      const openFeeds = (open.body as { feeds: { feed: string; pool: string | null; foreign_episodes?: { pool: string | null }[] }[] }).feeds;
      expect(openFeeds.find(f => f.feed === proxyFeed)?.pool).toBe(EXCLUDED);
      expect(openFeeds.find(f => f.feed === bleedFeed)?.foreign_episodes?.[0]?.pool).toBe(EXCLUDED);

      const shut = await call('feed-shares', {}, EXCLUDED);
      expect(shut.status).toBe(200);
      expect(EXCLUDED_RE.test(shut.text)).toBe(false);
      const shutFeeds = (shut.body as { feeds: { feed: string; pool: string | null; blocks: number | null; foreign_sets?: number; foreign_episodes?: { pool: string | null }[] }[] }).feeds;
      expect(shutFeeds.find(f => f.feed === proxyFeed)).toMatchObject({ pool: null, blocks: null });
      expect(shutFeeds.find(f => f.feed === bleedFeed)).toMatchObject({ foreign_sets: 10, foreign_episodes: [{ pool: null }] });
    } finally {
      await admin.query(`DELETE FROM template_set_feeds WHERE feed = ANY ($1::text[])`, [[proxyFeed, bleedFeed]]);
    }
  }, 60_000);

  // it.each needs the cases at collection time, before beforeAll has set H: iterate inside one test per route instead.
  for (const route of discoverRoutes()) {
    it(`/api/${route}`, async () => {
      const cs = cases()[route];
      expect(cs, `no case for /api/${route}: add one to cases()`).toBeDefined();
      for (const c of cs) {
        const label = `/api/${route}${c.qs ? `?${c.qs}` : ''}`;
        const open = await call(route, c, '');
        expect(open.status, `${label} without a blacklist: ${open.text.slice(0, 300)}`).toBe(200);
        if (!c.noPoolData) {
          expect(EXCLUDED_RE.test(open.text), `${label}: the seed doesn't reach this case (no ${EXCLUDED} without a blacklist)`).toBe(true);
        }
        if (c.aboveTip) expect(c.aboveTip(open.body).length, `${label}: the seed doesn't reach its work above the tip`).toBeGreaterThan(0);

        const shut = await call(route, c, EXCLUDED);
        expect(shut.status, `${label}: ${shut.text.slice(0, 300)}`).toBe(200);
        const paths = namePaths(shut.body);
        // every occurrence in the text is at a JSON path (nothing outside the parsed body)
        expect(EXCLUDED_RE.test(shut.text), `${label}: the name is in the text but at no JSON path`).toBe(paths.length > 0);
        const allowed = new Set((c.allow ?? []).map(a => a.path));
        expect([...new Set(paths)].filter(p => !allowed.has(p)), `${label} names the excluded pool`).toEqual([]);
        const unhit = [...allowed].filter(p => !paths.includes(p));
        expect(unhit, `${label}: allowlist entries no longer needed (remove them)`).toEqual([]);
        if (!c.noPoolData) expect(CONTROL_RE.test(shut.text), `${label}: the control pool is missing`).toBe(true);
        if (c.aboveTip) expect(c.aboveTip(shut.body), `${label} shows the excluded pool's work above the tip`).toEqual([]);
      }
    }, 60_000);
  }

  for (const route of discoverNonApiRoutes()) {
    it(`/${route}`, async () => {
      const cs = nonApiCases()[route];
      expect(cs, `no case for /${route}: add one to nonApiCases()`).toBeDefined();
      for (const c of cs) {
        const label = `/${route}${c.params ? ` ${JSON.stringify(c.params)}` : ''}`;
        const open = await callNonApi(route, c, '');
        expect(open.status, `${label} without a blacklist: ${open.text.slice(0, 300)}`).toBe(200);
        if (!c.noPoolData) {
          expect(EXCLUDED_RE.test(open.text), `${label}: the seed doesn't reach this case (no ${EXCLUDED} without a blacklist)`).toBe(true);
        }
        if (c.aboveTipText) {
          expect(c.aboveTipText(open.text), `${label}: the seed doesn't reach its work above the tip`).toBe(true);
        }

        const shut = await callNonApi(route, c, EXCLUDED);
        expect(shut.status, `${label}: ${shut.text.slice(0, 300)}`).toBe(200);
        if (c.allowText) {
          expect(EXCLUDED_RE.test(shut.text), `${label}: allowText entry no longer needed (remove it)`).toBe(true);
        } else {
          expect(EXCLUDED_RE.test(shut.text), `${label} names the excluded pool`).toBe(false);
        }
        if (!c.noPoolData) {
          expect(CONTROL_RE.test(shut.text), `${label}: the control pool is missing`).toBe(true);
        }
        if (c.aboveTipText) {
          expect(c.aboveTipText(shut.text), `${label} shows the excluded pool's work above the tip`).toBe(false);
        }
      }
    }, 60_000);
  }
});
