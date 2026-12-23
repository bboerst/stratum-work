/**
 * The redesign's fork words and filter groups (the Forks page, components/redesign/ForksPage.tsx; the Block page's
 * lanes, lib/blockFork.ts): the summary's episode, its kinds and groups, and a height's runs (/api/forks/timeline,
 * lib/forkLanes.ts) with their parents' roles. Pure and client-safe: unit-tested in lib/__tests__/forksPage.test.ts.
 * Nothing here infers anything new: the kinds are the summary's, the parents' statuses the timeline's
 * (docs/methodology.md, "Forks").
 */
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
  first_ms: number | null;       // null: only VPN connections built on it (their times are never compared)
  last_ms: number | null;
  duration_ms: number | null;
  from_ms: number;               // the extent's start (any connection): a date and a place in the list, never a time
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
  invalid_coinbase: { height: number; pools: { pool: string; templates: number; total_sats: number; subsidy_sats: number | null; reason?: 'out_of_bounds' | 'over_subsidy' }[] } | null;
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

export function groupOf(row: { kind: string }): ForkGroup {
  return row.kind === 'invalid_parent' || row.kind === 'invalid_coinbase' ? 'invalid' : row.kind as ForkGroup;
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

// ---------------------------------------------------------------------------------------------------------------------
// Words

export function fmtDuration(ms: number | null): string {
  if (ms === null) return '–';   // only VPN connections: no time
  const s = ms / 1000;
  if (s < 1) return `${Math.max(1, Math.round(ms))} ms`;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}
