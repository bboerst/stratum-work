/**
 * The read behind /api/reported-hashrate (lib/reportedHashrate.ts): the hourly points of the last 7 days (counted from
 * the newest hour stored) for the pools whose url is one of `urls` (normalized as normalizeUrl does, in SQL).
 * reported_hashrate is small (one row per pool and hour) and the route caches the answer, so a scan is fine.
 */
import { getPgPool } from './pg';
import { SERIES_DAYS, type HourRow } from '../reportedHashrate';

export async function getReportedHashrate(urls: readonly string[], source = 'miningpoolstats'): Promise<HourRow[]> {
  const { rows } = await getPgPool().query<{ url: string; at_s: string; eh: number }>(
    `WITH r AS (
       SELECT regexp_replace(regexp_replace(regexp_replace(lower(trim(pool_url)), '^[a-z]+://', ''), '^www\\.', ''), '/+$', '') AS url, at, hashrate
         FROM reported_hashrate
        WHERE source = $1 AND pool_url IS NOT NULL
          AND at > (SELECT max(at) FROM reported_hashrate WHERE source = $1) - make_interval(days => $3))
     SELECT url, extract(epoch FROM at)::bigint AS at_s, hashrate / 1e18 AS eh FROM r WHERE url = ANY($2::text[])`,
    [source, urls, SERIES_DAYS]);
  return rows.map(r => ({ url: r.url, at_s: Number(r.at_s), eh: Number(r.eh) }));
}
