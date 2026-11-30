/**
 * The realtime pre-fill's per-connection state (`/api/realtime-prefill?connections=all`, #321): which of a pool's
 * other connections are on work of their own right now, as the live stream would have said. The recent stored rows of
 * every connection are replayed in receive order through the same two decisions the stream's hub makes
 * (lib/streamConnections.ts judgeArrival), so the pre-fill and the stream can't drift. Pure: the rows come from
 * lib/db/connection-prefill.ts.
 *
 * A connection's row is shown while its last judgement was distinct work and came at most `silenceMs` ago (the
 * realtime table drops a row after 90 s without news: template_stream_silence()). The replay needs a warm-up: the
 * one-stream-per-pool rule needs `silenceMs` of activity before a row to know which connection is shown, and judging
 * needs `holdMs` either side. So rows are read from `now - REPLAY_MS`.
 */
import { judgeArrival, StreamConnections, STREAM_LEAD_MS } from './streamConnections';
import { STREAM_SILENCE_MS, StreamTemplateDedup } from './streamDedup';

/** How far back the replay reads: the oldest row that can still show, minus the warm-up (module comment). */
export const REPLAY_MS = STREAM_SILENCE_MS + STREAM_LEAD_MS + STREAM_SILENCE_MS + 2 * STREAM_LEAD_MS;

export interface ConnectionKeyRow {
  /** Receive time, µs since the epoch (text: exact). */
  received_us: string;
  source_id: number;
  name: string;
  site: string;
  replica: string;
  /** The pool's connection rank by (site, replica) over every source: 1 = a (connectionLabel). */
  conn: number;
  height: number;
  prev_hash: string;
  /** Any exact encoding of the branch list (equal lists give equal values). */
  branches: string;
  version: string;
  nbits: string;
  ntime: string;
}

export interface DistinctConnection {
  row: ConnectionKeyRow;
  /** How long ago the stream would have sent it (its judgement: received + holdMs). */
  ageMs: number;
}

export function distinctConnections(rows: ConnectionKeyRow[], nowMs: number, opts: { windowStartMs: number;
  holdMs?: number; silenceMs?: number }): DistinctConnection[] {
  const holdMs = opts.holdMs ?? STREAM_LEAD_MS;
  const silenceMs = opts.silenceMs ?? STREAM_SILENCE_MS;
  const dedup = new StreamTemplateDedup({ silenceMs });
  const connections = new StreamConnections({ holdMs });
  connections.reset(opts.windowStartMs);
  // Rows after `now` (written while the read ran) aren't part of this moment: judged against it, their events would be
  // in the future and hide the connection's last real one.
  const ordered = rows.map((row, i) => ({ row, i, at: Number(BigInt(row.received_us) / BigInt(1000)) }))
    .filter(r => r.at <= nowMs)
    .sort((a, b) => a.at - b.at || a.i - b.i);
  const last = new Map<string, { kind: 'template' | 'copy'; index: number; at: number }>();
  const keep = (events: ReturnType<StreamConnections['tick']>) => {
    for (const e of events) {
      last.set(JSON.stringify([e.pool, e.site, e.replica]), { kind: e.kind, index: Number(e.data ?? -1), at: e.at });
    }
  };
  for (const { row, i, at } of ordered) {
    keep(connections.tick(at));
    judgeArrival(dedup, connections, {
      pool_name: row.name, site: row.site, replica: row.replica, height: row.height, prev_hash: row.prev_hash,
      merkle_branches: row.branches, version: row.version, nbits: row.nbits, ntime: row.ntime,
    }, String(i), at);
  }
  keep(connections.tick(nowMs));
  const out: DistinctConnection[] = [];
  for (const e of last.values()) {
    if (e.kind !== 'template') continue;
    const ageMs = nowMs - (e.at + holdMs);
    if (ageMs >= 0 && ageMs <= silenceMs) out.push({ row: rows[e.index], ageMs });
  }
  return out;
}
