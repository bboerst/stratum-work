/**
 * Reads behind the realtime pre-fill's per-connection state (lib/connectionPrefill.ts, #321): the recent rows of every
 * connection, key columns only (the branch list as its SHA-256), then the full templates of the few that show.
 * Bounded by the pre-fill's heights and a receive time, as every templates read (CLAUDE.md "Data gotchas"). Excluded
 * pools (POOL_BLACKLIST) aren't read, nor kind 'vpn' sources (timing_source() false): the live stream doesn't carry
 * them, and the pre-fill replays its rules.
 */
import { getPgPool } from './pg';
import { templateRowToMiningNotify, type MiningNotify, type TemplateRow } from './pg-mapping';
import { blacklistedPoolNames } from '../poolBlacklist';
import type { ConnectionKeyRow } from '../connectionPrefill';
import { SOURCE_RANK_SQL } from './sources';

const RANKED_SOURCES = `(SELECT id, name, site, replica, timing_source(kind) AS timing, ${SOURCE_RANK_SQL}::int AS conn
    FROM sources)`;

export async function getConnectionKeyRows(hFrom: number, hTo: number, sinceMs: number): Promise<ConnectionKeyRow[]> {
  const { rows } = await getPgPool().query<ConnectionKeyRow>(
    `SELECT (extract(epoch FROM t.received_at) * 1000000)::bigint::text AS received_us, t.source_id::int AS source_id,
            s.name, s.site, s.replica, s.conn, t.height, encode(t.prev_hash, 'hex') AS prev_hash,
            encode(sha256(t.merkle_branches), 'hex') AS branches, t.version::text AS version, t.nbits::text AS nbits,
            t.ntime::text AS ntime
       FROM templates t JOIN ${RANKED_SOURCES} s ON s.id = t.source_id
      WHERE t.height BETWEEN $1 AND $2 AND t.received_at >= to_timestamp($3 / 1000.0)
        AND NOT (s.name = ANY ($4::text[])) AND s.timing
      ORDER BY t.received_at`,
    [hFrom, hTo, sinceMs, blacklistedPoolNames()]);
  return rows;
}

/** The full templates of the given rows (source, exact receive time), each with its own receive time and latency. */
export async function getConnectionTemplates(rows: Pick<ConnectionKeyRow, 'source_id' | 'received_us' | 'height'>[]): Promise<MiningNotify[]> {
  if (rows.length === 0) return [];
  const us = rows.map(r => Number(r.received_us));
  const { rows: out } = await getPgPool().query<TemplateRow>(
    `SELECT DISTINCT ON (t.source_id, t.received_at) t.source_id::int AS source_id, s.site, s.replica,
            s.name AS source_name, (extract(epoch FROM t.received_at) * 1000000)::bigint::text AS received_us, t.height,
            t.job_id, t.prev_hash, t.coinbase1, t.coinbase2, t.merkle_branches, t.version, t.nbits, t.ntime, t.clean_jobs,
            t.extranonce1, t.extranonce2_length, t.latency_ms, t.latency_method::text AS latency_method
       FROM templates t JOIN sources s ON s.id = t.source_id
       JOIN unnest($1::int[], $2::bigint[]) AS f(source_id, us)
         ON t.source_id = f.source_id AND (extract(epoch FROM t.received_at) * 1000000)::bigint = f.us
      WHERE t.height BETWEEN $3 AND $4
        AND t.received_at >= to_timestamp($5 / 1000000.0) AND t.received_at <= to_timestamp($6 / 1000000.0)
        AND NOT (s.name = ANY ($7::text[])) AND timing_source(s.kind)
      ORDER BY t.source_id, t.received_at, t.job_id`,
    [rows.map(r => r.source_id), rows.map(r => r.received_us), Math.min(...rows.map(r => r.height)),
      Math.max(...rows.map(r => r.height)), Math.min(...us) - 1000, Math.max(...us) + 1000, blacklistedPoolNames()]);
  return out.map(templateRowToMiningNotify);
}
