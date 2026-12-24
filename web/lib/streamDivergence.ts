/**
 * Lightweight per-pool divergence summary (#356): when the realtime table is in its default "Connections: One" mode,
 * the server still sees every connection (lib/streamConnections.ts). Instead of streaming ~45% more full templates
 * (`?connections=all`), the server compares each divergent connection's latest distinct template against the pool's
 * shown template and emits a tiny `connection_divergence` summary only when a pool's divergence state changes (or
 * expires after `silenceMs`).
 *
 * Pure and runtime-agnostic (no Node-only imports), so the server (`StreamHub`) and browser (`DataStreamContext`,
 * `RealtimeTable`) share the exact same types, ordering and formatting.
 */

import { compareLetters } from './connectionRows';

/** Same 90 s silence timeout as `STREAM_SILENCE_MS` / `CONNECTION_ROW_SILENCE_MS`. */
export const DIVERGENCE_SILENCE_MS = 90_000;

export interface DivergenceTemplateShape {
  height: number;
  prev_hash: string;
  merkle_branches: string[];
}

export interface DivergenceConnection {
  /** Connection letter ('b', 'c', …). */
  connection: string;
  /** Height of this connection's distinct template. */
  height: number;
  /** 0-based merkle branch indices that differ from the pool's shown template. */
  merkle_steps: number[];
  /** Number of merkle branches in this connection's distinct template. */
  branch_count: number;
  /** True when prev_hash differs from the pool's shown template. */
  prev_hash_diff?: boolean;
  /** True when this connection's template has no merkle branches (empty template). */
  other_empty?: boolean;
}

export interface PoolDivergenceMessage {
  type: 'connection_divergence';
  pool_name: string;
  entries: DivergenceConnection[];
}

export interface StreamDivergenceOptions {
  silenceMs: number;
  maxPools: number;
  maxConnectionsPerPool: number;
}

export const DEFAULT_STREAM_DIVERGENCE: StreamDivergenceOptions = {
  silenceMs: DIVERGENCE_SILENCE_MS,
  maxPools: 256,
  maxConnectionsPerPool: 16,
};

interface OtherEntry {
  connection: string;
  height: number;
  prev_hash: string;
  merkle_branches: string[];
  seenAt: number;
}

interface PoolDivergenceState {
  shown: DivergenceTemplateShape | null;
  others: Map<string, OtherEntry>;
  /** Last emitted entries JSON (empty string when none emitted / cleared). */
  lastEmitted: string;
}

/**
 * Computes which merkle branch steps and parent hash differ between the pool's shown template and another
 * connection's distinct template.
 */
export function computeDivergenceEntry(
  connection: string,
  other: DivergenceTemplateShape,
  shown: DivergenceTemplateShape | null,
): DivergenceConnection {
  const otherBranches = other.merkle_branches;
  const shownBranches = shown?.merkle_branches;
  const merkle_steps: number[] = [];
  if (shownBranches) {
    const len = Math.max(shownBranches.length, otherBranches.length);
    for (let i = 0; i < len; i++) {
      if ((shownBranches[i] ?? '') !== (otherBranches[i] ?? '')) merkle_steps.push(i);
    }
  }
  const entry: DivergenceConnection = {
    connection,
    height: other.height,
    merkle_steps,
    branch_count: otherBranches.length,
  };
  if (shown && shown.prev_hash !== other.prev_hash) entry.prev_hash_diff = true;
  if (otherBranches.length === 0) entry.other_empty = true;
  return entry;
}

/**
 * Server-side tracker fed by `StreamHub`: turns `StreamConnections` events + shown templates into change-only
 * `PoolDivergenceMessage` updates, bounded in memory.
 */
export class StreamDivergence {
  private readonly opts: StreamDivergenceOptions;
  private readonly pools = new Map<string, PoolDivergenceState>();

  constructor(opts: Partial<StreamDivergenceOptions> = {}) {
    this.opts = { ...DEFAULT_STREAM_DIVERGENCE, ...opts };
  }

  reset(): void {
    this.pools.clear();
  }

  /** Records the latest forwarded (shown) template for a pool. Returns a message only if its divergence summary changed. */
  recordShown(pool: string, shown: DivergenceTemplateShape): PoolDivergenceMessage | null {
    const state = this.pool(pool);
    state.shown = shown;
    if (state.others.size === 0 && state.lastEmitted === '') return null;
    return this.diffMessage(pool, state);
  }

  /**
   * Records a judged connection event (`template` = distinct work on `connection`, `copy` = distinct work ended).
   * Returns a message only when the pool's summarized divergence changes; repeated distinct templates with the same
   * height and differing steps refresh `seenAt` with zero wire traffic.
   */
  applyEvent(
    pool: string,
    connection: string,
    event: ({ kind: 'template' } & DivergenceTemplateShape) | { kind: 'copy'; height: number },
    now: number,
  ): PoolDivergenceMessage | null {
    const state = this.pool(pool);
    if (event.kind === 'template') {
      state.others.delete(connection);
      if (state.others.size >= this.opts.maxConnectionsPerPool) {
        const oldest = state.others.keys().next().value;
        if (oldest !== undefined) state.others.delete(oldest);
      }
      state.others.set(connection, {
        connection,
        height: event.height,
        prev_hash: event.prev_hash,
        merkle_branches: event.merkle_branches,
        seenAt: now,
      });
    } else {
      state.others.delete(connection);
    }
    return this.diffMessage(pool, state);
  }

  /** Drops entries silent for longer than `silenceMs`; returns update messages for pools whose summary changed. */
  prune(now: number): PoolDivergenceMessage[] {
    const out: PoolDivergenceMessage[] = [];
    for (const [pool, state] of this.pools) {
      let removed = false;
      for (const [conn, entry] of state.others) {
        if (now - entry.seenAt > this.opts.silenceMs) {
          state.others.delete(conn);
          removed = true;
        }
      }
      if (removed) {
        const msg = this.diffMessage(pool, state);
        if (msg) out.push(msg);
      }
      if (state.others.size === 0 && state.lastEmitted === '' && state.shown === null) {
        this.pools.delete(pool);
      }
    }
    return out;
  }

  /** Current non-empty divergence summaries (for a newly subscribing `?connections=summary` viewer), sorted by pool. */
  snapshot(now: number): PoolDivergenceMessage[] {
    this.prune(now);
    const out: PoolDivergenceMessage[] = [];
    for (const [pool, state] of this.pools) {
      const entries = this.computeEntries(state);
      if (entries.length > 0) out.push({ type: 'connection_divergence', pool_name: pool, entries });
    }
    return out.sort((a, b) => (a.pool_name < b.pool_name ? -1 : a.pool_name > b.pool_name ? 1 : 0));
  }

  poolCount(): number {
    return this.pools.size;
  }

  private computeEntries(state: PoolDivergenceState): DivergenceConnection[] {
    if (state.others.size === 0) return [];
    const minHeight = state.shown?.height ?? -Infinity;
    const entries: DivergenceConnection[] = [];
    for (const o of state.others.values()) {
      if (o.height < minHeight) continue;
      entries.push(computeDivergenceEntry(o.connection, o, state.shown));
    }
    entries.sort((a, b) => compareLetters(a.connection, b.connection));
    return entries;
  }

  private diffMessage(pool: string, state: PoolDivergenceState): PoolDivergenceMessage | null {
    const entries = this.computeEntries(state);
    const encoded = entries.length > 0 ? JSON.stringify(entries) : '';
    if (encoded === state.lastEmitted) return null;
    state.lastEmitted = encoded;
    return { type: 'connection_divergence', pool_name: pool, entries };
  }

  private pool(name: string): PoolDivergenceState {
    let p = this.pools.get(name);
    if (p === undefined) {
      p = { shown: null, others: new Map(), lastEmitted: '' };
      if (this.pools.size >= this.opts.maxPools) {
        const oldest = this.pools.keys().next().value;
        if (oldest !== undefined) this.pools.delete(oldest);
      }
    } else {
      this.pools.delete(name);
    }
    this.pools.set(name, p);
    return p;
  }
}

/**
 * Browser-side store for `connection_divergence` SSE messages (`?connections=summary`).
 */
export class ClientDivergenceStore {
  private readonly pools = new Map<string, DivergenceConnection[]>();
  /** Incremented whenever the stored map changes (for React snapshot comparison). */
  version = 0;

  applyStream(m: Record<string, unknown>): boolean {
    if (m.type !== 'connection_divergence' || typeof m.pool_name !== 'string' || !Array.isArray(m.entries)) return false;
    const parsed: DivergenceConnection[] = [];
    for (const raw of m.entries) {
      if (!raw || typeof raw !== 'object') continue;
      const e = raw as Record<string, unknown>;
      if (typeof e.connection !== 'string' || typeof e.height !== 'number' || !Number.isFinite(e.height)) continue;
      if (!Array.isArray(e.merkle_steps)) continue;
      const merkle_steps = e.merkle_steps.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0);
      const branch_count = typeof e.branch_count === 'number' && Number.isInteger(e.branch_count) && e.branch_count >= 0
        ? e.branch_count : 0;
      const entry: DivergenceConnection = { connection: e.connection, height: e.height, merkle_steps, branch_count };
      if (e.prev_hash_diff === true) entry.prev_hash_diff = true;
      if (e.other_empty === true) entry.other_empty = true;
      parsed.push(entry);
    }
    parsed.sort((a, b) => compareLetters(a.connection, b.connection));
    if (parsed.length === 0) {
      if (!this.pools.delete(m.pool_name)) return false;
      this.version += 1;
      return true;
    }
    const prev = this.pools.get(m.pool_name);
    if (prev && JSON.stringify(prev) === JSON.stringify(parsed)) return false;
    this.pools.set(m.pool_name, parsed);
    this.version += 1;
    return true;
  }

  clear(): void {
    if (this.pools.size === 0) return;
    this.pools.clear();
    this.version += 1;
  }

  /**
   * Handles a stream gap notification (#356): a real disconnect/reconnect clears divergence state (the server sends a
   * fresh snapshot on reconnect), whereas a local pause keeps EventSource open and keeps applying change-only updates
   * to the store so unpausing never loses ongoing divergence markers.
   */
  handleGap(poolName: string | undefined, reason?: 'disconnect' | 'pause' | 'burst'): void {
    if (poolName !== undefined || reason === 'pause') return;
    this.clear();
  }

  byPool(): Map<string, DivergenceConnection[]> {
    return new Map(this.pools);
  }
}

/** Keeps entries at or above the displayed pool row's height, reusing the input array when all entries qualify. */
export function visibleDivergence(
  entries: DivergenceConnection[] | undefined,
  rowHeight: number,
): DivergenceConnection[] | undefined {
  if (!entries || entries.length === 0) return undefined;
  let allMatch = true;
  for (const e of entries) {
    if (e.height < rowHeight) {
      allMatch = false;
      break;
    }
  }
  if (allMatch) return entries;
  const filtered = entries.filter(e => e.height >= rowHeight);
  return filtered.length > 0 ? filtered : undefined;
}

/** Compact step-range formatting: [0, 1, 2, 5, 7, 8, 9] -> "0–2, 5, 7–9". */
export function formatMerkleSteps(steps: number[]): string {
  if (steps.length === 0) return '';
  const sorted = [...new Set(steps)].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      parts.push(end - start >= 2 ? `${start}–${end}` : start === end ? `${start}` : `${start}, ${end}`);
      start = end = sorted[i];
    }
  }
  parts.push(end - start >= 2 ? `${start}–${end}` : start === end ? `${start}` : `${start}, ${end}`);
  return parts.join(', ');
}

/** One-line description of a divergent connection for the marker tooltip. */
export function describeDivergenceEntry(entry: DivergenceConnection): string {
  const details: string[] = [];
  if (entry.prev_hash_diff) details.push('different parent');
  if (entry.other_empty) details.push('empty template');
  if (entry.merkle_steps.length > 0) details.push(`Merk. ${formatMerkleSteps(entry.merkle_steps)}`);
  if (details.length === 0) details.push('same merkle branches (different ntime/header)');
  return `conn ${entry.connection}: ${details.join(', ')}`;
}
