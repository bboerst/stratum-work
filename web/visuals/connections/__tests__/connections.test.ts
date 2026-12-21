import { describe, it, expect } from "vitest";
import { asLabel, hostLabel, poolRows, retransPer1k } from "../selectors";
import type { ConnectionFeed, Connections } from "@/lib/connections";

const owner = { asn: null, as_name: null, provider: null, region: null, service: null };
const feed = (pool: string, site: string, o: Partial<ConnectionFeed> = {}): ConnectionFeed => ({
  pool, site, replica: "0", connections: 1, addresses: 1, address_group: null, shared_with: [], owner,
  peer_wscale: 7, options: 7, snd_mss: 1348, pmtu: 1400, rtt_ms_p50: 10, rtt_ms_min: 9, rttvar_ms_p50: 2,
  connect_ms_p50: 20, segs_out: 100, segs_in: 100, retrans: 0, rto: 0, reord_seen: 0, dsack_dups: 0,
  ends: { eof: 0, reset: 0, timeout: 0, no_response: 0, shutdown: 0, other: 0 }, ...o,
});
const data = (feeds: ConnectionFeed[]): Connections => ({ from_height: 1, to_height: 144, feeds, not_measured: 0 });

describe("connections", () => {
  it("names hosts by provider, region and AS", () => {
    expect(hostLabel({ ...owner, provider: "AWS", region: "us-east-2", service: "EC2" })).toBe("AWS us-east-2");
    expect(hostLabel({ ...owner, provider: "AWS", region: "GLOBAL", service: "GLOBALACCELERATOR" })).toBe("AWS Global Accelerator");
    expect(hostLabel({ ...owner, provider: "Cloudflare" })).toBe("Cloudflare");
    expect(hostLabel({ ...owner, asn: 14061, as_name: "DIGITALOCEAN-ASN - DigitalOcean, LLC" })).toBe("DigitalOcean, LLC");
    expect(hostLabel({ ...owner, asn: 64500 })).toBe("AS64500");
    expect(hostLabel(owner)).toBe("unknown");
    expect(asLabel("OVH OVH SAS")).toBe("OVH SAS");
    expect(asLabel("AS-HOSTINGER Hostinger Operations UAB")).toBe("Hostinger Operations UAB");
    expect(asLabel("SELECTEL-MSK JSC Selectel")).toBe("JSC Selectel");
    expect(asLabel("YandexCloud Yandex.Cloud LLC")).toBe("YandexCloud Yandex.Cloud LLC");
  });

  it("rolls feeds up per pool: hosts, window scales, per-site RTT, ends, shared addresses", () => {
    const s = poolRows(data([
      feed("A", "x", { rtt_ms_min: 1, owner: { ...owner, provider: "Cloudflare" }, peer_wscale: 13, address_group: 1, shared_with: ["B"] }),
      feed("A", "y", { rtt_ms_min: 14, owner: { ...owner, provider: "Cloudflare" }, peer_wscale: 13, address_group: 1, shared_with: ["B"],
        ends: { eof: 2, reset: 1, timeout: 0, no_response: 0, shutdown: 5, other: 0 }, retrans: 3, segs_out: 300 }),
      feed("B", "x", { owner: { ...owner, as_name: "X - Hoster" }, address_group: 1, shared_with: ["A"] }),
    ]), "host");
    expect(s.sites).toEqual(["x", "y"]);
    const a = s.rows.find(r => r.pool === "A")!;
    expect(a.hosts).toEqual(["Cloudflare"]);
    expect(a.wscales).toEqual([13]);
    expect(a.rtts.map(r => r.min)).toEqual([1, 14]);
    expect(a.ended).toBe(3);                 // our own restarts don't count
    expect(a.shared_with).toEqual(["B"]);
    expect(retransPer1k(a)).toBeCloseTo(7.5);
    expect(s.rows.find(r => r.pool === "B")!.rtts.map(r => r.min)).toEqual([9, null]);
    expect(s.show).toEqual({ wscale: true, ended: true, retrans: true, shared: true });
    expect(s.rows.map(r => r.pool)).toEqual(["A", "B"]);   // by host label: Cloudflare < Hoster
  });

  it("hides columns that never vary, and sorts by ended connections or RTT", () => {
    const s = poolRows(data([feed("A", "x", { rtt_ms_min: 50 }), feed("B", "x", { rtt_ms_min: 5,
      ends: { eof: 1, reset: 0, timeout: 0, no_response: 0, shutdown: 0, other: 0 } })]), "ends");
    expect(s.show).toEqual({ wscale: false, ended: true, retrans: false, shared: false });
    expect(s.rows.map(r => r.pool)).toEqual(["B", "A"]);
    expect(poolRows(data([feed("A", "x", { rtt_ms_min: 50 }), feed("B", "x", { rtt_ms_min: 5 })]), "rtt").rows.map(r => r.pool)).toEqual(["B", "A"]);
  });
});
