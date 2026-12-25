/**
 * connection_facts() (db/migrations/20261216000001_connection_facts.sql), the read behind /api/connections, against a
 * real, migrated database, as a user in the stratum_web role. It must never return an address, a port, a host name,
 * a DNS answer or a raw error, and the web role must not read the tables behind it (ingest_events, address_owners).
 *
 * Seed (documentation addresses only): feeds A and B of two pools reach the same IPv4 address, feed C an IPv6 one.
 * A has two connections: the first ends with a reset whose raw error text carries both addresses. A's address has an
 * owner row. Skipped unless a test database is configured:
 *
 *   PG_TEST_HOST=… PG_TEST_USER=web PG_TEST_PASSWORD=… PG_TEST_ADMIN_DSN=postgresql://… npm test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { isPgTestEnabled } from './pgTestHelper';

const env = process.env;
const enabled = isPgTestEnabled();

describe.skipIf(!enabled)('connection_facts()', () => {
  const run = Math.floor(Date.now() / 1000) % 40_000;
  const SITE = `zz-conn-${run}`;
  const [PA, PB, PC] = ['connA', 'connB', 'connC'].map(n => `${n}-${run}`);
  const V4 = '198.51.100.77', V6 = '2001:db8::77', LOCAL = '10.99.0.7';
  const SECRETS = [V4, V6, LOCAL, '3333', 'pool.example.invalid', 'connection reset by peer'];
  const NOW = Math.floor(Date.now() / 1000);   // one clock for every snapshot: a connection is keyed by its connect time
  let admin: Client, web: Client;
  const sid: Record<string, number> = {};
  let unmeasuredBefore = 0;

  const snap = (src: string, connAgoS: number, atAgoS: number, detail: Record<string, unknown>) => admin.query(
    `INSERT INTO ingest_events (source_id, kind, started_at, ended_at, templates, detail)
     VALUES ($1, 'tcp', to_timestamp($2::float8), to_timestamp($3::float8), 0, $4::jsonb)`,
    [sid[src], NOW - connAgoS, NOW - atAgoS, JSON.stringify(detail)]);
  const ti = (rtt: number, segsOut: number, retrans: number) =>
    ({ rtt: rtt * 1000, rttvar: 500, min_rtt: rtt * 900, snd_wscale: 13, options: 7, snd_mss: 1348, pmtu: 1400,
       segs_out: segsOut, segs_in: segsOut, total_retrans: retrans, total_rto: 0, reord_seen: 0, dsack_dups: 0 });
  const connect = (addr: string, rtt: number) => ({ phase: 'connect', remote_addr: addr, local_addr: `${LOCAL}:51000`,
    connect_ms: 12.5, dns: { addrs: [V4, V6], cname: 'pool.example.invalid.' }, tcp_info: ti(rtt, 2, 0) });

  async function cleanup() {
    await admin.query(`DELETE FROM ingest_events WHERE source_id IN (SELECT id FROM sources WHERE site = $1)`, [SITE]);
    await admin.query(`DELETE FROM sources WHERE site = $1`, [SITE]);
    await admin.query(`DELETE FROM address_owners WHERE addr = ANY ($1::inet[])`, [[V4, V6]]);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: env.PG_TEST_ADMIN_DSN });
    web = new Client({ host: env.PG_TEST_HOST, port: Number(env.PG_TEST_PORT ?? 5432), database: env.PG_TEST_DATABASE ?? 'stratum',
      user: env.PG_TEST_USER, password: env.PG_TEST_PASSWORD });
    await admin.connect();
    await web.connect();
    await cleanup();
    const unmeasured = async () => (await web.query(`SELECT connection_unmeasured(now() - interval '2 hours', now()) AS n`)).rows[0].n;
    unmeasuredBefore = await unmeasured();
    // a VPN feed with a session record in the window: not measured
    const vpn = (await admin.query(`INSERT INTO sources (name, site, replica, kind) VALUES ($1, $2, '0', 'vpn') RETURNING id`, [`connV-${run}`, SITE])).rows[0].id;
    await admin.query(`INSERT INTO ingest_events (source_id, kind, started_at, ended_at, templates) VALUES ($1, 'session', to_timestamp($2::float8), to_timestamp($3::float8), 5)`,
      [vpn, NOW - 5000, NOW - 1000]);
    for (const p of [PA, PB, PC]) {
      sid[p] = (await admin.query(`INSERT INTO sources (name, site, replica) VALUES ($1, $2, '0') RETURNING id`, [p, SITE])).rows[0].id;
    }
    // A, first connection: connect, a sample, then a reset (raw error text with both addresses)
    await snap(PA, 3000, 3000, connect(`${V4}:3333`, 10));
    await snap(PA, 3000, 2000, { phase: 'sample', tcp_info: ti(12, 50, 1) });
    await snap(PA, 3000, 1900, { phase: 'end', tcp_info: ti(12, 60, 2),
      end: `read tcp ${LOCAL}:51000->${V4}:3333: read: connection reset by peer` });
    // A, second connection: connect and a sample
    await snap(PA, 1800, 1800, connect(`${V4}:3333`, 8));
    await snap(PA, 1800, 600, { phase: 'sample', tcp_info: ti(9, 40, 0) });
    await snap(PB, 1500, 1500, connect(`${V4}:3333`, 20));
    await snap(PC, 1500, 1500, connect(`[${V6}]:3333`, 30));
    await admin.query(`INSERT INTO address_owners (addr, asn, as_name, prefix, provider) VALUES ($1, 64500, 'EXAMPLE-NET', '198.51.100.0/24', 'ExampleCDN')`, [V4]);
  });

  afterAll(async () => {
    if (admin) { await cleanup(); await admin.end(); }
    if (web) await web.end();
  });

  const facts = async () => (await web.query(
    `SELECT * FROM connection_facts(now() - interval '2 hours', now()) WHERE site = $1 ORDER BY pool`, [SITE])).rows;

  it('never returns an address, a port, a host name, a DNS answer or a raw error', async () => {
    const out = JSON.stringify(await facts());
    for (const s of SECRETS) expect(out).not.toContain(s);
  });

  it('counts VPN and relay feeds as not measured, and gives them no row', async () => {
    expect((await web.query(`SELECT connection_unmeasured(now() - interval '2 hours', now()) AS n`)).rows[0].n).toBe(unmeasuredBefore + 1);
    expect((await facts()).map(r => r.pool)).not.toContain(`connV-${run}`);
  });

  it('keeps the tables behind it from the web role', async () => {
    await expect(web.query('SELECT 1 FROM ingest_events LIMIT 1')).rejects.toThrow(/permission denied/);
    await expect(web.query('SELECT 1 FROM address_owners LIMIT 1')).rejects.toThrow(/permission denied/);
  });

  it('groups feeds by address, adds the owner, counts connections, counters and end classes', async () => {
    const [a, b, c] = await facts();
    expect([a.pool, b.pool, c.pool]).toEqual([PA, PB, PC]);
    expect(a.address_group).toBe(b.address_group);
    expect(c.address_group).not.toBe(a.address_group);
    expect([a.provider, a.asn, a.as_name, c.provider]).toEqual(['ExampleCDN', 64500, 'EXAMPLE-NET', null]);
    expect([a.connections, a.addresses, a.peer_wscale, a.options]).toEqual([2, 1, 13, 7]);
    // each connection counted at its last snapshot: 60 + 40 segments, 2 + 0 retransmits
    expect([Number(a.segs_out), Number(a.retrans)]).toEqual([100, 2]);
    expect([a.ends_reset, a.ends_eof, a.ends_other]).toEqual([1, 0, 0]);
    expect(a.rtt_ms_min).toBeCloseTo(7.2);
    expect(a.connect_ms_p50).toBeCloseTo(12.5);
  });

  it('classifies end reasons without returning them', async () => {
    const r = (await web.query(`SELECT connection_end_class(x) AS c FROM unnest($1::text[]) x`,
      [['shutdown', 'EOF', 'client: EOF', 'mining.subscribe: no response to mining.subscribe within 30s',
        `raw-read tcp ${LOCAL}:1->${V4}:2: i/o timeout`, 'pool: connection reset by peer', 'something else']])).rows;
    expect(r.map(x => x.c)).toEqual(['shutdown', 'eof', 'eof', 'no_response', 'timeout', 'reset', 'other']);
  });
});
