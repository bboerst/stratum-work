/**
 * The redesign's Forks page (#462; components/redesign/ForksPage.tsx): what it draws, worked out from the Forks
 * summary's rows (lib/forkRaces.ts) and a height's runs (/api/forks/timeline, lib/forkLanes.ts). Pure and client-safe:
 * unit-tested in lib/__tests__/forksPage.test.ts. Nothing here infers anything new: the kinds are the summary's, the
 * parents' statuses the timeline's (docs/methodology.md, "Forks").
 */
import type { RaceRow } from './forkRaces';
import type { LaneRun, LaneParent } from './forkLanes';
import type { ParentKind } from './parentKind';

/** The episode kinds (lib/unknownParents.ts). */
export type ForkKind = 'stale' | 'bitcoin_block' | 'never_appeared' | 'other_chain' | 'invalid_parent' | 'invalid_coinbase' | 'undetermined';

/** What the page reads of an episode. */
export interface ForkEpisode {
  parent: string;
  height: number;
  heights: number[];
  pools: { pool: string; connections: string[]; templates: number }[];
  first_ms: number;
  last_ms: number;
  duration_ms: number;
  templates: number;
  kind: ForkKind;
  facts: {
    tip_at_first: number | null;
    nbits: string[];
    bitcoin_bits: string | null;
    bitcoin_difficulty: boolean | null;
    pow_ok: boolean;
    pow_bits: string;
    stale_block: { height: number; header_source: string | null; miner: string | null; prev: string | null } | null;
  };
  invalid_coinbase: { height: number; pools: { pool: string; templates: number; total_sats: number; subsidy_sats: number | null }[] } | null;
}

/**
 * A row's filter group. The two kinds of invalid work (an invalid parent, an invalid coinbase on our own chain) are one
 * group, "Invalid"; a race with an invalid coinbase stays a race, with the finding marked on it.
 */
export type ForkGroup = 'stale' | 'bitcoin_block' | 'never_appeared' | 'other_chain' | 'invalid' | 'undetermined';
export const GROUPS: readonly ForkGroup[] = ['stale', 'bitcoin_block', 'never_appeared', 'invalid', 'undetermined', 'other_chain'];
export const GROUP_LABEL: Record<ForkGroup, string> = {
  stale: 'Race', bitcoin_block: 'Unrecorded block', never_appeared: 'Never appeared', other_chain: 'Other chain',
  invalid: 'Invalid', undetermined: 'Undetermined',
};
export const KIND_LABEL: Record<ForkKind, string> = {
  stale: 'Race', bitcoin_block: 'Unrecorded block', never_appeared: 'Never appeared', other_chain: 'Other chain',
  invalid_parent: 'Invalid parent', invalid_coinbase: 'Invalid coinbase', undetermined: 'Undetermined',
};

export function groupOf(row: Pick<RaceRow, 'kind'>): ForkGroup {
  return row.kind === 'invalid_parent' || row.kind === 'invalid_coinbase' ? 'invalid' : row.kind as ForkGroup;
}

/** Recorded (a stale block we hold) or inferred (every other kind of parent); an invalid coinbase is a recorded finding. */
export function isRecorded(kind: string): boolean {
  return kind === 'stale' || kind === 'invalid_coinbase';
}

/** Whether a row has an invalid-coinbase finding (an episode of its own, or a badge on a race). */
export function hasInvalidCoinbase(row: RaceRow<ForkEpisode>): boolean {
  return row.episodes.some(e => e.kind === 'invalid_coinbase' || e.invalid_coinbase !== null);
}

/** The pools whose work is in a row, each once, in the order of their first appearance. */
export function rowPools(row: RaceRow<ForkEpisode>): string[] {
  return [...new Set(row.episodes.flatMap(e => e.pools.map(p => p.pool)))];
}

// ---------------------------------------------------------------------------------------------------------------------
// One height's runs

/**
 * What a parent is to the height's work, for colour and words: the block before (height - 2, a pool going back),
 * our active chain's block at height - 1, a stale block we recorded, or an unknown parent with its inferred kind.
 */
export type ParentRole = 'previous' | 'canonical' | 'stale' | ParentKind | 'undetermined';

export function roleOf(p: Pick<LaneParent, 'status' | 'kind'>): ParentRole {
  if (p.status === 'previous' || p.status === 'canonical' || p.status === 'stale') return p.status;
  return p.kind ?? 'undetermined';
}

const ROLE_WORD: Partial<Record<ParentRole, string>> = {
  bitcoin_block: 'unrecorded', never_appeared: 'never appeared', other_chain: 'other chain',
  invalid_parent: 'invalid parent', undetermined: 'undetermined',
};

const fmt = (n: number) => n.toLocaleString('en-US');

/** A parent's long label, for legends and hovers. */
export function roleTitle(role: ParentRole, h: number): string {
  if (role === 'previous') return `the block before, ${fmt(h - 2)} (going back)`;
  if (role === 'canonical') return `the active chain's block ${fmt(h - 1)}`;
  if (role === 'stale') return `a stale block at ${fmt(h - 1)}`;
  return `an unknown parent (${ROLE_WORD[role] ?? role}, inferred)`;
}

export interface Run {
  from: number;         // ms after the height's first template
  to: number;
  parent: number;       // index into the height's parents
  role: ParentRole;
  invalid: boolean;
  empty: boolean;
}

/** A lane's runs with their ends: each run lasts until the next one, the last until the lane's end. */
export function laneRuns(lane: { runs: readonly LaneRun[]; end: number }, parents: readonly Pick<LaneParent, 'status' | 'kind'>[]): Run[] {
  return lane.runs.map((r, i) => ({
    from: r[0],
    to: Math.max(r[0], i + 1 < lane.runs.length ? lane.runs[i + 1][0] : lane.end),
    parent: r[1],
    role: parents[r[1]] ? roleOf(parents[r[1]]) : 'undetermined',
    invalid: r[2] === 1,
    empty: r[3] === 1,
  }));
}

/** Whether a lane did any work on a parent other than the active chain's block or the block before. */
export function onFork(runs: readonly Run[]): boolean {
  return runs.some(r => r.role !== 'canonical' && r.role !== 'previous');
}

/** The run a time falls in (hover readout), or null past the lane's end. */
export function runAt(runs: readonly Run[], ms: number): Run | null {
  for (let i = runs.length - 1; i >= 0; i--) if (ms >= runs[i].from) return ms <= runs[i].to ? runs[i] : null;
  return null;
}

/**
 * Who mined the blocks at the parent's height (h - 1): the active chain's block and any stale ones, from the blocks
 * we know there (/api/forks/timeline's `blocks`); a stale block's miner falls back to the summary's record. The miner
 * is the pool its coinbase identifies (inferred from the coinbase, as everywhere on the site); null when unidentified.
 */
export interface HeightMiners { active: { miner: string | null; hash: string } | null; stale: { miner: string | null; hash: string }[] }

export function heightMiners(
  blocks: readonly { hash: string; height: number; best: boolean; miner?: string | null }[] | null,
  row: Pick<RaceRow<ForkEpisode>, 'heights' | 'episodes'>,
): HeightMiners {
  const ph = row.heights[0] - 1;
  const at = (blocks ?? []).filter(b => b.height === ph);
  const best = at.find(b => b.best);
  const stale = new Map<string, { miner: string | null; hash: string }>();
  for (const b of at) if (!b.best) stale.set(b.hash, { miner: b.miner ?? null, hash: b.hash });
  for (const e of row.episodes) {
    const sb = e.facts.stale_block;
    if (e.kind !== 'stale' || !sb || sb.height !== ph) continue;
    const known = stale.get(e.parent);
    if (!known) stale.set(e.parent, { miner: sb.miner, hash: e.parent });
    else if (!known.miner) known.miner = sb.miner;
  }
  return { active: best ? { miner: best.miner ?? null, hash: best.hash } : null, stale: [...stale.values()] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Words

export function fmtDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 1) return `${Math.max(1, Math.round(ms))} ms`;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

const btc = (sats: number) => `${(sats / 1e8).toFixed(8)} BTC`;

/**
 * Why an episode has its kind, as one sentence from the summary's facts (the checks that decided it, not every check).
 * Inferred kinds say so.
 */
export function evidence(e: ForkEpisode): string {
  const f = e.facts, ph = e.height - 1;
  const tip = f.tip_at_first;
  switch (e.kind) {
    case 'stale': {
      const sb = f.stale_block;
      return `Built on a stale block we recorded at ${fmt(sb?.height ?? ph)}${sb?.miner ? `, mined by ${sb.miner}` : ''}.`;
    }
    case 'bitcoin_block':
      return `Built on a block at ${fmt(ph)} that neither our node nor the stale-block records hold; its hash meets Bitcoin's difficulty (bits ${f.pow_bits}), so it is inferred to be a real block we never saw.`;
    case 'never_appeared':
      return `Built on a block at ${fmt(ph)} that no node we know of accepted: its hash meets Bitcoin's difficulty, but every template on it was empty and pools went back to the block before. Inferred.`;
    case 'other_chain': {
      const away = tip === null ? '' : ` Its height, ${fmt(ph)}, is ${fmt(Math.abs(ph - tip))} blocks ${ph < tip ? 'below' : 'above'} our tip then.`;
      return `Another chain's block: the templates' difficulty bits ${f.nbits[0] ?? '?'} aren't Bitcoin's (${f.bitcoin_bits ?? 'unknown'}) at that height. Inferred.${away}`;
    }
    case 'invalid_parent':
      return `The parent's hash misses the target of its own bits (${f.pow_bits}): it can't be a valid block, so no work on it could ever be.`;
    case 'invalid_coinbase':
      return `Built on the active chain's block ${fmt(ph)}, with a coinbase that pays more than the block can: ${invalidPays(e)}.`;
    case 'undetermined':
      return `The parent is in neither our node's chain nor the stale-block records, and the facts don't decide what it is.`;
  }
}

/** Where a stale block's header came from (stale_blocks.header_source): our node, or a public dataset (with its link). */
export function headerSource(source: string | null | undefined): { text: string; href?: string } | null {
  if (!source) return null;
  if (source === 'node') return { text: 'our node' };
  if (source === 'bitcoin-data/stale-blocks') return { text: source, href: 'https://github.com/bitcoin-data/stale-blocks' };
  return { text: source };
}

/** Who paid what in an invalid-coinbase finding. */
export function invalidPays(e: Pick<ForkEpisode, 'invalid_coinbase'>): string {
  return (e.invalid_coinbase?.pools ?? [])
    .map(p => `${p.pool} ${btc(p.total_sats)}${p.subsidy_sats != null ? ` against a subsidy of ${btc(p.subsidy_sats)}` : ''}`)
    .join('; ');
}

/**
 * The sides of a fork at one height: each parent other than the block before, with the pools whose work was on it at
 * any time (a pool that switched counts on both sides) and how many template providers those pools are, by the epoch's
 * grouping (pools with identical transaction sets; modelled). A pool in no group has an unknown provider and isn't
 * counted as one.
 */
export interface Side {
  parent: number;
  role: ParentRole;
  hash: string;
  pools: string[];
  providers: string[][];   // the groups among its pools (each the side's pools in that group)
  unknown: string[];       // its pools with no provider
}

export function sides(
  lanes: { pool: string; runs: readonly Run[] }[],
  parents: readonly Pick<LaneParent, 'hash' | 'status' | 'kind'>[],
  groups: readonly (readonly string[])[] | null,
): Side[] {
  const groupOf = new Map<string, number>();
  (groups ?? []).forEach((g, i) => g.forEach(p => groupOf.set(p, i)));
  const order: ParentRole[] = ['canonical', 'stale', 'bitcoin_block', 'never_appeared', 'invalid_parent', 'other_chain', 'undetermined'];
  const out: Side[] = [];
  parents.forEach((p, i) => {
    const role = roleOf(p);
    if (role === 'previous') return;
    const pools = lanes.filter(l => l.runs.some(r => r.parent === i)).map(l => l.pool);
    if (pools.length === 0) return;
    const by = new Map<number, string[]>();
    const unknown: string[] = [];
    for (const pool of pools) {
      const g = groupOf.get(pool);
      if (g === undefined) unknown.push(pool); else by.set(g, [...(by.get(g) ?? []), pool]);
    }
    out.push({ parent: i, role, hash: p.hash, pools, providers: [...by.values()].sort((a, b) => b.length - a.length), unknown });
  });
  return out.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
}

/**
 * Where each pool's work at the height ended: the parent of its last run, and whether it also built on another parent
 * at the height (the block before, which a pool going back builds on, doesn't count as another side).
 */
export function lastParents(lanes: { pool: string; runs: readonly Run[] }[]): Map<string, { parent: number; switched: boolean }> {
  const out = new Map<string, { parent: number; switched: boolean }>();
  for (const l of lanes) {
    if (l.runs.length === 0) continue;
    const sidesOn = new Set(l.runs.filter(r => r.role !== 'previous').map(r => r.parent));
    out.set(l.pool, { parent: l.runs[l.runs.length - 1].parent, switched: sidesOn.size > 1 });
  }
  return out;
}
