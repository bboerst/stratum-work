/**
 * Connection letters for the live stream's `?connections=all` mode (#321): a pool's sources ranked by (site, replica)
 * over the `sources` table (lib/db/sources.ts), as the history views and the height page label them. Never from the
 * connections the stream happens to see: b stays b while a is down.
 *
 * Cached in memory; refreshed in the background every `refreshMs` and on a miss (a new collector), at most every
 * `retryMs`. `letter()` never waits: an unknown connection (or no database) gives null, and the caller sends nothing
 * for it rather than a guessed letter.
 *
 * `isVpn()`: whether the connection is a kind 'vpn' source (sources.kind; its receive times include a tunnel, so it
 * never takes part in timing). Kind 'vpn' collectors don't publish to the live stream; if one does, the hub drops its
 * templates (lib/streamHub.ts). From the same cache, never waiting: an unknown connection is not known as one.
 */
import { connectionLabel } from './parentKind';
import type { SourceRankSql } from './db/sources';

export type RankLoader = () => Promise<SourceRankSql[]>;

const defaultLoader: RankLoader = async () => {
  const { enableHistoricalData } = await import('./db/blocks');
  if (!enableHistoricalData) return [];
  const { getSourceRanks } = await import('./db/sources');
  return getSourceRanks();
};

const id = (pool: string, site: string, replica: string) => JSON.stringify([pool, site, replica]);

export class ConnectionRanks {
  private letters = new Map<string, string>();
  private vpn = new Set<string>();
  private loadedAt = -Infinity;
  private triedAt = -Infinity;
  private loading: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly loader: RankLoader = defaultLoader,
    private readonly refreshMs = 5 * 60_000,
    private readonly retryMs = 30_000,
  ) {}

  /** Subscribe to successful ranking refreshes (used by StreamHub to push newly resolved letters, #357). */
  onRefresh(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** The connection's letter ('a', 'b', …), or null while it isn't known. */
  letter(pool: string, site: string, replica: string, now: number = Date.now()): string | null {
    const l = this.letters.get(id(pool, site, replica)) ?? null;
    if ((l === null || now - this.loadedAt > this.refreshMs) && now - this.triedAt >= this.retryMs) void this.refresh(now);
    return l;
  }

  /** Whether the connection is known as a kind 'vpn' source (false while it isn't known); refreshes like letter(). */
  isVpn(pool: string, site: string, replica: string, now: number = Date.now()): boolean {
    const key = id(pool, site, replica);
    if ((!this.letters.has(key) || now - this.loadedAt > this.refreshMs) && now - this.triedAt >= this.retryMs) void this.refresh(now);
    return this.vpn.has(key);
  }

  /** Reloads the ranking (one load at a time); keeps the previous one if it fails. */
  refresh(now: number = Date.now()): Promise<void> {
    if (this.loading) return this.loading;
    this.triedAt = now;
    this.loading = (async () => {
      try {
        const rows = await this.loader();
        const next = new Map<string, string>();
        const vpn = new Set<string>();
        for (const r of rows) {
          next.set(id(r.name, r.site, r.replica), connectionLabel(r.conn));
          if (r.kind === 'vpn') vpn.add(id(r.name, r.site, r.replica));
        }
        this.letters = next;
        this.vpn = vpn;
        this.loadedAt = now;
        for (const cb of this.listeners) {
          try { cb(); } catch { /* ignore */ }
        }
      } catch (err) {
        console.error('Live stream: could not read the connection ranking:', err instanceof Error ? err.message : err);
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }
}
