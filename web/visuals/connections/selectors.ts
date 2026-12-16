import type { ConnectionFeed, Connections, Ends, Owner } from "@/lib/connections";

// Pure data shaping for Connections: unit-tested in __tests__/, no React or DOM here.

export type Sort = "host" | "ends" | "rtt";

export interface SiteRtt { site: string; min: number | null; p50: number | null; jitter: number | null }

export interface PoolRow {
  pool: string;
  hosts: string[];
  wscales: number[];
  rtts: SiteRtt[];
  /** Other pools reaching an address this pool's feeds reached. */
  shared_with: string[];
  addresses: number;
  connections: number;
  ends: Ends;
  ended: number;
  segs_out: number;
  retrans: number;
  feeds: ConnectionFeed[];
}

export interface Shaped {
  rows: PoolRow[];
  sites: string[];
  /** Show a column only when it varies (or isn't all zero): numbers that never change say nothing. */
  show: { wscale: boolean; ended: boolean; retrans: boolean; shared: boolean };
}

/** A registry holder name without its handle: "DIGITALOCEAN-ASN - DigitalOcean, LLC" → "DigitalOcean, LLC",
 *  "AS-HOSTINGER Hostinger Operations UAB" → "Hostinger Operations UAB", "OVH OVH SAS" → "OVH SAS". */
export function asLabel(name: string): string {
  const i = name.indexOf(" - ");
  if (i >= 0) return name.slice(i + 3);
  const [first, ...rest] = name.split(" ");
  return rest.length && (first.includes("-") || /^[A-Z0-9]+$/.test(first)) ? rest.join(" ") : name;
}

export function hostLabel(o: Owner): string {
  if (o.provider === "AWS" && o.service === "GLOBALACCELERATOR") return "AWS Global Accelerator";
  if (o.provider) return o.region && o.region !== "GLOBAL" ? `${o.provider} ${o.region}` : o.provider;
  if (o.as_name) return asLabel(o.as_name);
  return o.asn !== null ? `AS${o.asn}` : "unknown";
}

const uniq = <T,>(xs: T[]) => [...new Set(xs)];
const ENDED: (keyof Ends)[] = ["eof", "reset", "timeout", "no_response", "other"];

export function poolRows(data: Connections, sort: Sort): Shaped {
  const byPool = new Map<string, ConnectionFeed[]>();
  for (const f of data.feeds) {
    if (!byPool.has(f.pool)) byPool.set(f.pool, []);
    byPool.get(f.pool)!.push(f);
  }
  const sites = uniq(data.feeds.map(f => f.site)).sort();
  const rows: PoolRow[] = [...byPool].map(([pool, feeds]) => {
    const ends: Ends = { eof: 0, reset: 0, timeout: 0, no_response: 0, shutdown: 0, other: 0 };
    for (const f of feeds) for (const k of Object.keys(ends) as (keyof Ends)[]) ends[k] += f.ends[k];
    const rtts = sites.map((site): SiteRtt => {
      const at = feeds.filter(f => f.site === site);
      const pick = (vals: (number | null)[], fn: (...v: number[]) => number) => {
        const v = vals.filter((x): x is number => x !== null);
        return v.length ? fn(...v) : null;
      };
      return { site, min: pick(at.map(f => f.rtt_ms_min), Math.min), p50: pick(at.map(f => f.rtt_ms_p50), Math.min),
        jitter: pick(at.map(f => f.rttvar_ms_p50), Math.max) };
    });
    return {
      pool, feeds, rtts, ends,
      hosts: uniq(feeds.map(f => hostLabel(f.owner))).sort(),
      wscales: uniq(feeds.map(f => f.peer_wscale).filter((x): x is number => x !== null)).sort((a, b) => a - b),
      shared_with: uniq(feeds.flatMap(f => f.shared_with)).sort(),
      addresses: uniq(feeds.map(f => f.address_group)).filter(g => g !== null).length,
      connections: feeds.reduce((s, f) => s + f.connections, 0),
      ended: ENDED.reduce((s, k) => s + ends[k], 0),
      segs_out: feeds.reduce((s, f) => s + f.segs_out, 0),
      retrans: feeds.reduce((s, f) => s + f.retrans, 0),
    };
  });
  const minRtt = (r: PoolRow) => Math.min(...r.rtts.map(x => x.min ?? Infinity));
  const byName = (a: PoolRow, b: PoolRow) => a.pool.localeCompare(b.pool);
  rows.sort(sort === "ends" ? (a, b) => b.ended - a.ended || byName(a, b)
    : sort === "rtt" ? (a, b) => minRtt(a) - minRtt(b) || byName(a, b)
    : (a, b) => a.hosts.join().localeCompare(b.hosts.join()) || (a.wscales[0] ?? 0) - (b.wscales[0] ?? 0) || byName(a, b));
  return {
    rows, sites,
    show: {
      wscale: uniq(rows.flatMap(r => r.wscales)).length > 1,
      ended: rows.some(r => r.ended > 0),
      retrans: rows.some(r => r.retrans > 0),
      shared: rows.some(r => r.shared_with.length > 0),
    },
  };
}

/** Retransmitted segments per 1,000 sent. */
export function retransPer1k(r: Pick<PoolRow, "retrans" | "segs_out">): number | null {
  return r.segs_out > 0 ? (r.retrans / r.segs_out) * 1000 : null;
}

export const END_LABELS: Record<keyof Ends, string> = {
  eof: "closed by the pool", reset: "reset", timeout: "timed out", no_response: "no answer",
  shutdown: "our restart", other: "other error",
};
