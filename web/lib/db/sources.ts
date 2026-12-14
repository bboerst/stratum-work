/**
 * Every pool's connections (sources) with their rank: 1 = a, 2 = b (lib/parentKind.ts connectionLabel), the ranking
 * the de-duplicated reads use (templates_copies' source_rank, db/migrations/20261213000001_vpn_sources.sql): timeable
 * sources first, then by (site, replica) in "C" collation. A kind 'vpn' source (timing_source() false: its receive
 * times include a tunnel) ranks after every timeable source of its pool, so it never changes another's letter.
 * Excluded pools (POOL_BLACKLIST) aren't read.
 */
import { getPgPool } from './pg';
import { blacklistedPoolNames } from '../poolBlacklist';

/**
 * The rank of a source within its pool, over `sources` read unqualified (FROM sources): every read that labels or
 * ranks connections uses this one expression, so they agree with templates_copies.
 */
export const SOURCE_RANK_SQL =
  'dense_rank() OVER (PARTITION BY name ORDER BY NOT timing_source(kind), site COLLATE "C", replica COLLATE "C")';

export interface SourceRankSql { name: string; site: string; replica: string; conn: number; kind?: string | null }

export async function getSourceRanks(): Promise<SourceRankSql[]> {
  const { rows } = await getPgPool().query<SourceRankSql>(
    `SELECT name, site, replica, ${SOURCE_RANK_SQL}::int AS conn, kind
       FROM sources WHERE NOT (name = ANY($1::text[]))`, [blacklistedPoolNames()]);
  return rows;
}
