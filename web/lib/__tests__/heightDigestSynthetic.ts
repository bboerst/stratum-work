/**
 * Synthetic templates for the height digest's tests, and the counting getTemplateCounts does in SQL
 * (lib/db/height-digest.ts) written out in TypeScript: the unit tests feed the digest from it, and the Postgres test
 * (pgHeightDigest.test.ts) inserts the same templates and checks that the statement returns exactly these rows.
 * Made-up feed names only.
 */
import { blockMatches } from '../blockTemplateMatches';
import type { DigestBlockSql, TemplateCountSql } from '../db/height-digest';
import { buildDigest, countsByHeight, type DigestInputs, type HeightDigest } from '../heightDigest';

export interface SyntheticTemplate {
  height: number;
  feed: string;
  conn: number;                  // the feed's connection: 1 = a, 2 = b
  at: number;                    // receive time, ms since the epoch
  parent: string;                // display-order hex of the block it builds on
  set: string;                   // its transaction set ('' = an empty template)
  ntime?: number;                // tells re-sends of one set apart (default: the receive time's second)
}

const key = (...parts: (string | number)[]) => parts.join('\u0001');

/**
 * getTemplateCounts' rows for these templates (all taken to be inside their height's window). `blockSets`: per height
 * with a block on the active chain, its transaction set ('' = an empty block, null = its merkle path isn't stored);
 * every other set is taken to be one merkle branch long.
 */
export function countTemplates(templates: readonly SyntheticTemplate[], blockSets: ReadonlyMap<number, string | null> = new Map()): TemplateCountSql[] {
  const ntime = (t: SyntheticTemplate) => t.ntime ?? Math.floor(t.at / 1000);
  // per_source: each exact template per connection
  const perSource = new Map<string, { t: SyntheticTemplate; n: number; first: number }>();
  for (const t of templates) {
    const k = key(t.height, t.feed, t.conn, t.parent, t.set, ntime(t));
    const e = perSource.get(k);
    if (e) { e.n++; e.first = Math.min(e.first, t.at); } else perSource.set(k, { t, n: 1, first: t.at });
  }
  // per_key: copies on a feed's other connections matched one-to-one
  const perKey = new Map<string, { t: SyntheticTemplate; n: number; first: number }>();
  for (const s of perSource.values()) {
    const k = key(s.t.height, s.t.feed, s.t.parent, s.t.set, ntime(s.t));
    const e = perKey.get(k);
    if (e) { e.n = Math.max(e.n, s.n); e.first = Math.min(e.first, s.first); } else perKey.set(k, { t: s.t, n: s.n, first: s.first });
  }
  // per_set: per feed, parent and transaction set
  const perSet = new Map<string, { t: SyntheticTemplate; n: number; first: number }>();
  for (const s of perKey.values()) {
    const k = key(s.t.height, s.t.feed, s.t.parent, s.t.set);
    const e = perSet.get(k);
    if (e) { e.n += s.n; e.first = Math.min(e.first, s.first); } else perSet.set(k, { t: s.t, n: s.n, first: s.first });
  }
  const us = (ms: number | null) => (ms === null ? null : String(ms * 1000));
  const min = (xs: number[]) => (xs.length ? Math.min(...xs) : null);
  const row = (r: Partial<TemplateCountSql> & Pick<TemplateCountSql, 'kind' | 'height' | 'feed'>): TemplateCountSql => ({
    other: null, parent: null, templates: null, sets: null, empty_templates: null, conns: null, first_us: null,
    first_empty_us: null, first_set_us: null, ...r });
  const out: TemplateCountSql[] = [];
  const feeds = new Map<string, { height: number; feed: string }>();
  for (const s of perSet.values()) feeds.set(key(s.t.height, s.t.feed), { height: s.t.height, feed: s.t.feed });
  const setsOf = new Map<string, Set<string>>();
  for (const [fk, { height, feed }] of feeds) {
    const mine = [...perSet.values()].filter(s => s.t.height === height && s.t.feed === feed);
    const sets = new Set(mine.filter(s => s.t.set !== '').map(s => s.t.set));
    setsOf.set(fk, sets);
    out.push(row({
      kind: 'feed', height, feed, templates: mine.reduce((n, s) => n + s.n, 0), sets: sets.size,
      empty_templates: mine.filter(s => s.t.set === '').reduce((n, s) => n + s.n, 0),
      conns: new Set(templates.filter(t => t.height === height && t.feed === feed).map(t => t.conn)).size,
      first_us: us(min(mine.map(s => s.first))), first_empty_us: us(min(mine.filter(s => s.t.set === '').map(s => s.first))),
      first_set_us: us(min(mine.filter(s => s.t.set !== '').map(s => s.first))),
    }));
    for (const parent of new Set(mine.map(s => s.t.parent))) {
      const on = mine.filter(s => s.t.parent === parent);
      out.push(row({ kind: 'parent', height, feed, parent, templates: on.reduce((n, s) => n + s.n, 0), first_us: us(min(on.map(s => s.first))) }));
    }
    const block = blockSets.get(height);
    const carrying = [...perSource.values()].filter(s => s.t.height === height && s.t.feed === feed && !!block && s.t.set === block);
    if (carrying.length > 0) {
      out.push(row({ kind: 'match', height, feed, templates: carrying.reduce((n, s) => n + s.n, 0),
        conns: new Set(carrying.map(s => s.t.conn)).size, first_us: us(min(carrying.map(s => s.first))) }));
    }
  }
  for (const [ka, a] of feeds) {
    for (const [kb, b] of feeds) {
      if (a.height !== b.height || !(a.feed < b.feed)) continue;
      const shared = [...setsOf.get(ka)!].filter(s => setsOf.get(kb)!.has(s)).length;
      if (shared > 0) out.push(row({ kind: 'pair', height: a.height, feed: a.feed, other: b.feed, sets: shared }));
    }
  }
  for (const [height, set] of blockSets) out.push(row({ kind: 'block', height, feed: '', sets: set === null ? null : set === '' ? 0 : 1 }));
  const order = (r: TemplateCountSql) => key(String(r.height).padStart(9, '0'), r.kind, r.feed, r.other ?? '', r.parent ?? '');
  return out.sort((x, y) => (order(x) < order(y) ? -1 : order(x) > order(y) ? 1 : 0));
}

/** A display-order block hash for a height: 'b' blocks are the active chain's. */
export const hashOf = (height: number, tag = 'b') => `${'0'.repeat(8)}${tag.padEnd(8, '0')}${String(height).padStart(48, '0')}`;

export function blockRow(height: number, seenMs: number, o: Partial<DigestBlockSql> = {}): DigestBlockSql {
  return {
    height, hash: hashOf(height), pool: 'Pool One', identified_by: 'address', template_creator: null,
    seen_ms: String(seenMs), seen_via: 'zmq', time_ms: String(seenMs - 4000), tx_count: 3000 + (height % 7) * 100,
    size: 1_500_000 + (height % 5) * 20_000, weight: 3_990_000, branches: 12, has_findings: false, flags: null, ...o,
  };
}

export interface FeedPlan {
  feed: string;
  conns?: number;                // connections (default 1): every template arrives on each, the second 40 ms later
  lagMs?: number;                // its first template after the block before (default 200)
  emptyMs?: number;              // how long it sends only an empty template first (default 2,000; 0: none)
  periodMs?: number;             // a new transaction set this often (default 30,000)
  sets?: string;                 // the name its sets go by: feeds with the same name receive identical sets (default: the feed)
  parent?: string;               // default: the active chain's block at height - 1
}

/** An ordinary height: each feed sends an empty template, then a new transaction set every period until the block. */
export function ordinaryHeight(height: number, fromMs: number, toMs: number, feeds: readonly FeedPlan[]): SyntheticTemplate[] {
  const out: SyntheticTemplate[] = [];
  for (const f of feeds) {
    const parent = f.parent ?? hashOf(height - 1);
    const start = fromMs + (f.lagMs ?? 200);
    const emptyMs = f.emptyMs ?? 2000;
    const add = (at: number, set: string) => {
      for (let c = 1; c <= (f.conns ?? 1); c++) out.push({ height, feed: f.feed, conn: c, at: at + (c - 1) * 40, parent, set, ntime: Math.floor(at / 1000) });
    };
    if (emptyMs > 0) add(start, '');
    for (let at = start + emptyMs, k = 0; at < toMs; at += f.periodMs ?? 30_000, k++) add(at, `${f.sets ?? f.feed}:${height}:${k}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// A scenario: 21 ordinary heights and then the height asked for

export const H = 900_100;
export const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);   // the block at H reaches our node
export const INTERVAL_MS = 600_000;
/** When the block at a height reached our node: one every ten minutes. */
export const seenAt = (height: number) => T0 + (height - H) * INTERVAL_MS;

/** Alpha and Beta receive identical sets, as do Eta and Theta; the others have their own. */
export const FEEDS: readonly FeedPlan[] = [
  { feed: 'Alpha', conns: 2, sets: 'x' },
  { feed: 'Beta', lagMs: 400, emptyMs: 3000, sets: 'x' },
  { feed: 'Gamma', lagMs: 900, emptyMs: 0, periodMs: 20_000 },
  { feed: 'Eta', lagMs: 500, sets: 'y' },
  { feed: 'Theta', lagMs: 600, sets: 'y' },
  { feed: 'Iota', lagMs: 700 },
  { feed: 'Kappa', lagMs: 800 },
  { feed: 'Lambda', lagMs: 1000 },
  { feed: 'Zeta', lagMs: 1100 },
];

/** The transaction set of the baseline's blocks: Alpha's and Beta's sixth set at even heights, no stored set at odd ones. */
export const baselineBlockSet = (height: number) => (height % 2 === 0 ? `x:${height}:5` : 'not-on-our-feeds');

export interface Scenario { templates: SyntheticTemplate[]; rows: TemplateCountSql[]; blocks: DigestBlockSql[]; blockSets: Map<number, string | null> }

/**
 * Heights H - 21 … H - 1 ordinary (`before`), then H with `target` feeds and `block` (null: no block at H yet, its
 * templates run for `targetMs`).
 */
export function scenario(target: readonly FeedPlan[] = FEEDS, block: Partial<DigestBlockSql> | null = {}, targetMs = INTERVAL_MS,
  before: readonly FeedPlan[] = FEEDS): Scenario {
  const templates: SyntheticTemplate[] = [];
  const blocks: DigestBlockSql[] = [];
  const blockSets = new Map<number, string | null>();
  // the block the first of these heights builds on (no templates of its own height here)
  blocks.push(blockRow(H - 22, seenAt(H - 22)));
  blockSets.set(H - 22, baselineBlockSet(H - 22));
  for (let h = H - 21; h < H; h++) {
    templates.push(...ordinaryHeight(h, seenAt(h - 1), seenAt(h), before));
    blocks.push(blockRow(h, seenAt(h)));
    blockSets.set(h, baselineBlockSet(h));
  }
  templates.push(...ordinaryHeight(H, seenAt(H - 1), seenAt(H - 1) + targetMs, target));
  if (block) {
    blocks.push(blockRow(H, seenAt(H), block));
    blockSets.set(H, `x:${H}:5`);
  }
  return { templates, rows: countTemplates(templates, blockSets), blocks, blockSets };
}

/** FEEDS with some changed (null: without that feed) and some added. */
export const plan = (changes: Record<string, Partial<FeedPlan> | null>, added: FeedPlan[] = []): FeedPlan[] =>
  [...FEEDS.filter(f => changes[f.feed] !== null).map(f => ({ ...f, ...changes[f.feed] })), ...added];

/** When the scenario's digest is computed: a minute after the block at H. */
export const NOW = T0 + 60_000;

/** The block's matches as /api/block-template-matches gives them: Alpha (both connections) and Beta carried its set. */
export function targetMatch(state: 'verified' | 'no_match' = 'verified') {
  const first = (seenAt(H - 1) + 200 + 2000 + 5 * 30_000) * 1000;
  const row = (pool: string, conn: number, source_id: number, first_us: number, full: boolean) => ({
    block_hash: hashOf(H), pool, conn, source_id, first_us: String(first_us), n_rows: '1', branches: 12,
    match_depth: full ? 12 : 8, full_match: full, coinbase_prefix: pool === 'Alpha', coinbase_suffix: pool === 'Alpha', coinbase_layout: true,
  });
  const rows = state === 'verified'
    ? [row('Alpha', 1, 1, first, true), row('Alpha', 2, 2, first + 40_000, true), row('Beta', 1, 3, first + 1_200_000, true)]
    : [row('Gamma', 1, 4, first, false)];
  return blockMatches([{ block_hash: hashOf(H), pool: 'Pool One', seen_ms: String(seenAt(H)), branches: 12, coinbase_known: true }], rows, [])[0];
}

export function digestOf(s: Scenario, o: Partial<DigestInputs> = {}): HeightDigest {
  const final = new Map<number, boolean>();
  for (let h = H - 21; h <= H; h++) final.set(h, h < H);
  const hasBlock = s.blocks.some(b => b.height === H);
  return buildDigest({
    height: H, tip: hasBlock ? H : H - 1, now: NOW, counts: countsByHeight(s.rows, H - 21, H, final, NOW), blocks: s.blocks,
    stale: [], match: hasBlock ? targetMatch() : null, forks: { tip_height: hasBlock ? H : H - 1, episodes: [] }, drop: new Set(), ...o,
  });
}
