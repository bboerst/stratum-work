/**
 * The read behind /api/connections (lib/connections.ts shapes it): connection_facts() over the time since the first
 * recorded block of the last n arrived, and how many feeds collected through a VPN or a relay in that time
 * (connection_unmeasured()), whose connections aren't measured. connection_facts() never returns an address (db/migrations/
 * 20261216000001_connection_facts.sql). Excluded pools count: this is history, not live work (docs/methodology.md,
 * "Pools excluded from the live site").
 */
import { getPgPool } from './pg';
import type { ConnectionFactRow, ConnectionsInputs } from '../connections';

export async function getConnectionsInputs(n: number): Promise<ConnectionsInputs | null> {
  const pool = getPgPool();
  const { rows: [tip] } = await pool.query<{ tip: number | null }>('SELECT max(height) AS tip FROM blocks_best');
  if (tip?.tip === null || tip?.tip === undefined) return null;
  const to = Number(tip.tip);
  const from = Math.max(0, to - n + 1);
  const { rows: [start] } = await pool.query<{ at: Date | null }>(
    'SELECT min(seen_at) AS at FROM blocks_best WHERE height BETWEEN $1 AND $2', [from, to]);
  if (!start?.at) return null;
  const [facts, unmeasured] = await Promise.all([
    pool.query<ConnectionFactRow>('SELECT * FROM connection_facts($1, now())', [start.at]),
    pool.query<{ n: number }>('SELECT connection_unmeasured($1, now()) AS n', [start.at]),
  ]);
  return { from_height: from, to_height: to, rows: facts.rows, not_measured: Number(unmeasured.rows[0]?.n ?? 0) };
}
