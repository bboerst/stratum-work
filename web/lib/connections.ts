/**
 * Connections (/api/connections, the /v/connections visual; docs/methodology.md, "Connections"): what each collector's
 * direct pool connection looks like at the TCP level, from the database's connection_facts(), which never returns an
 * address, a port, a host name, a DNS answer or a raw error. Feeds that reached the same address in the window share
 * an address group; `shared_with` names the other pools in it.
 */

export const WINDOWS = [144, 1008] as const;

export interface ConnectionFactRow {
  source_id: number; pool: string; site: string; replica: string; connections: number; addresses: number;
  address_group: number | null; asn: number | null; as_name: string | null; provider: string | null;
  region: string | null; service: string | null; peer_wscale: number | null; options: number | null;
  snd_mss: number | null; pmtu: number | null; rtt_ms_p50: number | null; rtt_ms_min: number | null;
  rttvar_ms_p50: number | null; segs_out: number | null; segs_in: number | null; retrans: number | null;
  rto: number | null; reord_seen: number | null; dsack_dups: number | null; connect_ms_p50: number | null;
  ends_eof: number; ends_reset: number; ends_timeout: number; ends_no_response: number; ends_shutdown: number;
  ends_other: number;
}

export interface ConnectionsInputs {
  from_height: number;
  to_height: number;
  rows: ConnectionFactRow[];
  not_measured: number;
}

export interface Owner {
  asn: number | null; as_name: string | null; provider: string | null; region: string | null; service: string | null;
}

export interface Ends { eof: number; reset: number; timeout: number; no_response: number; shutdown: number; other: number }

export interface ConnectionFeed {
  pool: string; site: string; replica: string;
  connections: number; addresses: number;
  address_group: number | null;
  /** Other pools whose feeds reached the same address in the window. */
  shared_with: string[];
  owner: Owner;
  peer_wscale: number | null; options: number | null; snd_mss: number | null; pmtu: number | null;
  rtt_ms_p50: number | null; rtt_ms_min: number | null; rttvar_ms_p50: number | null; connect_ms_p50: number | null;
  segs_out: number; segs_in: number; retrans: number; rto: number; reord_seen: number; dsack_dups: number;
  ends: Ends;
}

export interface Connections {
  from_height: number;
  to_height: number;
  feeds: ConnectionFeed[];
  /** Feeds collecting through a VPN or a relay in the window: their TCP connection isn't the pool's, so not measured. */
  not_measured: number;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function deriveConnections(i: ConnectionsInputs): Connections {
  const poolsByGroup = new Map<number, Set<string>>();
  for (const r of i.rows) {
    if (r.address_group === null) continue;
    const g = Number(r.address_group);
    if (!poolsByGroup.has(g)) poolsByGroup.set(g, new Set());
    poolsByGroup.get(g)!.add(r.pool);
  }
  const feeds = i.rows.map((r): ConnectionFeed => {
    const g = num(r.address_group);
    return {
      pool: r.pool, site: r.site, replica: r.replica,
      connections: Number(r.connections), addresses: Number(r.addresses ?? 0),
      address_group: g,
      shared_with: g === null ? [] : [...poolsByGroup.get(g)!].filter(p => p !== r.pool).sort(),
      owner: { asn: num(r.asn), as_name: r.as_name, provider: r.provider, region: r.region, service: r.service },
      peer_wscale: num(r.peer_wscale), options: num(r.options), snd_mss: num(r.snd_mss), pmtu: num(r.pmtu),
      rtt_ms_p50: num(r.rtt_ms_p50), rtt_ms_min: num(r.rtt_ms_min), rttvar_ms_p50: num(r.rttvar_ms_p50),
      connect_ms_p50: num(r.connect_ms_p50),
      segs_out: Number(r.segs_out ?? 0), segs_in: Number(r.segs_in ?? 0), retrans: Number(r.retrans ?? 0),
      rto: Number(r.rto ?? 0), reord_seen: Number(r.reord_seen ?? 0), dsack_dups: Number(r.dsack_dups ?? 0),
      ends: {
        eof: Number(r.ends_eof), reset: Number(r.ends_reset), timeout: Number(r.ends_timeout),
        no_response: Number(r.ends_no_response), shutdown: Number(r.ends_shutdown), other: Number(r.ends_other),
      },
    };
  });
  return { from_height: i.from_height, to_height: i.to_height, feeds, not_measured: i.not_measured };
}
