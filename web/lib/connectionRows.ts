/**
 * The realtime table's extra rows (#321): per pool, each other connection whose latest work matches no other
 * connection's, from the live stream's `?connections=all` messages and the pre-fill's `connections`. Pure, so it is
 * unit-tested without a browser (lib/__tests__/connectionRows.test.ts). Never part of the template buffer: the views
 * that read the buffer see one stream per pool, as before.
 *
 * - `connection_template` sets the connection's row; `connection_copy` removes it.
 * - A row goes after `silenceMs` (90 s, template_stream_silence()) without news, counted on this browser's clock from
 *   when it arrived (a pre-fill row from the server's `age_ms`).
 * - Within one live run the stream wins: a pre-fill (which can be a few seconds old, and cached) never brings back or
 *   replaces a row for a connection the stream has spoken about since. A gap (pause, reconnect, a lost connection)
 *   ends the run: messages were missed, so the next pre-fill is trusted again.
 * - Letters: `letterOf()` gives a connection's letter from the pre-fill's `letters` and the stream's templates.
 */
import type { StratumV1Data } from './types';

export const CONNECTION_ROW_SILENCE_MS = 90_000;

export interface ConnectionRow {
  pool_name: string;
  connection: string;
  data: StratumV1Data;
  /** When this browser got it (ms, its own clock). */
  seenAt: number;
}

export interface PrefillConnections {
  connections?: { connection?: unknown; age_ms?: unknown; template?: unknown }[];
  letters?: { pool_name?: unknown; site?: unknown; replica?: unknown; connection?: unknown }[];
}

const key = (pool: string, connection: string) => `${pool}\0${connection}`;
const sourceKey = (pool: string, site: string, replica: string) => JSON.stringify([pool, site, replica]);

export class ConnectionRows {
  private readonly rows = new Map<string, ConnectionRow>();
  private readonly letters = new Map<string, string>();
  /** Connections the stream has spoken about in this live run. */
  private readonly spoken = new Set<string>();
  /** Changes whenever the rows do (React snapshots compare it). */
  version = 0;

  constructor(private readonly silenceMs = CONNECTION_ROW_SILENCE_MS) {}

  /** A `?connections=all` stream message (parsed). */
  applyStream(m: Record<string, unknown>, now: number): void {
    if (m.type === 'connection_letters' && Array.isArray(m.letters)) {
      for (const raw of m.letters) {
        if (!raw || typeof raw !== 'object') continue;
        const l = raw as { pool_name?: unknown; site?: unknown; replica?: unknown; connection?: unknown };
        if (typeof l.pool_name === 'string' && typeof l.site === 'string' && typeof l.replica === 'string'
          && typeof l.connection === 'string') {
          this.learn(l.pool_name, l.site, l.replica, l.connection);
        }
      }
      return;
    }
    const connection = m.connection;
    if (typeof connection !== 'string') return;
    if (m.type === 'connection_template') {
      const data = m.data as StratumV1Data | undefined;
      if (!data || typeof data !== 'object' || typeof data.pool_name !== 'string') return;
      const k = key(data.pool_name, connection);
      this.spoken.add(k);
      this.learn(data.pool_name, data.site, data.replica, connection);
      this.rows.set(k, { pool_name: data.pool_name, connection, data, seenAt: now });
      this.version += 1;
    } else if (m.type === 'connection_copy' && typeof m.pool_name === 'string') {
      const k = key(m.pool_name, connection);
      this.spoken.add(k);
      if (this.rows.delete(k)) this.version += 1;
    }
  }

  /** The pre-fill's per-connection state (`/api/realtime-prefill?connections=all`). */
  applyPrefill(body: PrefillConnections, now: number): void {
    for (const l of body.letters ?? []) {
      if (typeof l.pool_name === 'string' && typeof l.site === 'string' && typeof l.replica === 'string'
        && typeof l.connection === 'string') this.learn(l.pool_name, l.site, l.replica, l.connection);
    }
    if (!Array.isArray(body.connections)) return;   // no per-connection state in this response: keep the rows
    const listed = new Set<string>();
    for (const c of body.connections) {
      const data = c.template as StratumV1Data | undefined;
      if (typeof c.connection !== 'string' || !data || typeof data.pool_name !== 'string') continue;
      const age = typeof c.age_ms === 'number' && Number.isFinite(c.age_ms) ? Math.max(0, c.age_ms) : 0;
      if (age > this.silenceMs) continue;
      const k = key(data.pool_name, c.connection);
      listed.add(k);
      if (this.spoken.has(k)) continue;
      this.rows.set(k, { pool_name: data.pool_name, connection: c.connection, data, seenAt: now - age });
      this.version += 1;
    }
    // A row the pre-fill doesn't list, and the stream hasn't spoken about since the last gap, has ended (its notice
    // was missed during the gap).
    for (const [k] of this.rows) {
      if (!listed.has(k) && !this.spoken.has(k)) {
        this.rows.delete(k);
        this.version += 1;
      }
    }
  }

  /** Forget every row (the view stopped asking for them). Letters are kept. */
  clear(): void {
    if (this.rows.size) this.version += 1;
    this.rows.clear();
    this.spoken.clear();
  }

  /** Messages were missed: the next pre-fill is trusted again for every connection. */
  gap(): void {
    this.spoken.clear();
  }

  /** Drops rows silent for longer than silenceMs. */
  prune(now: number): void {
    for (const [k, r] of this.rows) {
      if (now - r.seenAt > this.silenceMs) {
        this.rows.delete(k);
        this.version += 1;
      }
    }
  }

  /** The rows, by pool, each pool's in letter order. */
  byPool(): Map<string, ConnectionRow[]> {
    const out = new Map<string, ConnectionRow[]>();
    for (const r of this.rows.values()) {
      let list = out.get(r.pool_name);
      if (!list) out.set(r.pool_name, (list = []));
      list.push(r);
    }
    for (const list of out.values()) list.sort((a, b) => compareLetters(a.connection, b.connection));
    return out;
  }

  letterOf(pool: string, site: string | undefined, replica: string | undefined): string | undefined {
    return typeof site === 'string' && typeof replica === 'string' ? this.letters.get(sourceKey(pool, site, replica)) : undefined;
  }

  private learn(pool: string, site: unknown, replica: unknown, connection: string): void {
    if (typeof site !== 'string' || typeof replica !== 'string') return;
    const k = sourceKey(pool, site, replica);
    if (this.letters.get(k) !== connection) {
      this.letters.set(k, connection);
      this.version += 1;
    }
  }
}

/** a < b < … < z < c27 < c28 (connectionLabel order). */
export function compareLetters(a: string, b: string): number {
  const rank = (l: string) => (/^[a-z]$/.test(l) ? l.charCodeAt(0) - 96 : Number(l.slice(1)) || 0);
  return rank(a) - rank(b);
}
