"""Who owns each address the collectors' pool connections reached (address_owners; db/migrations/
20261216000001_connection_facts.sql), for the Connections visual. Public data only, nothing sent to the pools:

  - the routing registry (RIPEstat prefix-overview): the AS announcing the address, its holder name and the prefix;
  - the address ranges providers publish: AWS (with region and service), Google Cloud (with region), Cloudflare and
    Oracle Cloud (with region). The most specific matching range wins; for AWS a named service beats the catch-all
    "AMAZON".

Every interval (ADDRESS_OWNERS_INTERVAL_S, default 0 = off) the backend looks up every address a connect snapshot
(ingest_events kind tcp) reached in the last LOOKBACK and upserts its row. A failed source leaves its fields empty for
that run; the next run tries again. The addresses stay private: only connection_facts() reads this table, and it
returns owners, never addresses.

    python -m address_owners [--since-days 7]   # one run, prints a JSON summary
"""
from __future__ import annotations

import argparse
import ipaddress
import json
import logging
import sys
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger("backend.address_owners")

LOOKBACK = timedelta(days=7)
TIMEOUT_S = 20

AWS_URL = "https://ip-ranges.amazonaws.com/ip-ranges.json"
GCP_URL = "https://www.gstatic.com/ipranges/cloud.json"
CLOUDFLARE_URLS = ("https://www.cloudflare.com/ips-v4", "https://www.cloudflare.com/ips-v6")
ORACLE_URL = "https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json"
RIPE_URL = "https://stat.ripe.net/data/prefix-overview/data.json"

Network = Any  # ipaddress.IPv4Network | IPv6Network
Range = Tuple[Network, str, Optional[str], Optional[str]]  # (network, provider, region, service)


def _get(url: str, params: Optional[Dict[str, str]] = None) -> Any:
    import requests
    r = requests.get(url, params=params, timeout=TIMEOUT_S)
    r.raise_for_status()
    return r


def parse_aws(doc: Dict[str, Any]) -> List[Range]:
    out = [(ipaddress.ip_network(p["ip_prefix"]), "AWS", p.get("region"), p.get("service"))
           for p in doc.get("prefixes", [])]
    out += [(ipaddress.ip_network(p["ipv6_prefix"]), "AWS", p.get("region"), p.get("service"))
            for p in doc.get("ipv6_prefixes", [])]
    return out


def parse_gcp(doc: Dict[str, Any]) -> List[Range]:
    out = []
    for p in doc.get("prefixes", []):
        net = p.get("ipv4Prefix") or p.get("ipv6Prefix")
        if net:
            out.append((ipaddress.ip_network(net), "Google Cloud", p.get("scope"), p.get("service")))
    return out


def parse_cloudflare(text: str) -> List[Range]:
    return [(ipaddress.ip_network(line.strip()), "Cloudflare", None, None)
            for line in text.splitlines() if line.strip() and not line.startswith("#")]


def parse_oracle(doc: Dict[str, Any]) -> List[Range]:
    return [(ipaddress.ip_network(c["cidr"]), "Oracle Cloud", r.get("region"), ",".join(c.get("tags", [])) or None)
            for r in doc.get("regions", []) for c in r.get("cidrs", [])]


def load_ranges(get: Callable[..., Any] = _get) -> Tuple[List[Range], List[str]]:
    """Every provider's published ranges; returns (ranges, providers that failed)."""
    ranges: List[Range] = []
    failed: List[str] = []
    sources = [("AWS", lambda: parse_aws(get(AWS_URL).json())),
               ("Google Cloud", lambda: parse_gcp(get(GCP_URL).json())),
               ("Cloudflare", lambda: [r for u in CLOUDFLARE_URLS for r in parse_cloudflare(get(u).text)]),
               ("Oracle Cloud", lambda: parse_oracle(get(ORACLE_URL).json()))]
    for name, load in sources:
        try:
            ranges += load()
        except Exception as e:
            logger.warning("address owners: %s ranges not loaded: %s", name, e)
            failed.append(name)
    return ranges, failed


def provider_of(addr: str, ranges: List[Range]) -> Optional[Tuple[str, Optional[str], Optional[str]]]:
    """The most specific published range holding addr: (provider, region, service). AWS lists every prefix under the
    catch-all service "AMAZON" too: an equally specific named service wins."""
    a = ipaddress.ip_address(addr)
    best = None
    for net, provider, region, service in ranges:
        if net.version != a.version or a not in net:
            continue
        key = (net.prefixlen, service not in (None, "AMAZON"))
        if best is None or key > best[0]:
            best = (key, (provider, region, service))
    return best[1] if best else None


def registry_of(addr: str, get: Callable[..., Any] = _get) -> Dict[str, Any]:
    """The announcing AS, its holder and the announced prefix (RIPEstat prefix-overview); {} when unknown."""
    data = get(RIPE_URL, params={"resource": addr}).json().get("data", {})
    if not data.get("announced") or not data.get("asns"):
        return {}
    first = data["asns"][0]
    return {"asn": int(first["asn"]), "as_name": first.get("holder"), "prefix": data.get("resource")}


def run_once(store: Any, now: datetime, get: Callable[..., Any] = _get, lookback: timedelta = LOOKBACK,
             pause_s: float = 0.2) -> Dict[str, Any]:
    addrs = sorted(a for a in store.connection_addresses(now - lookback) if a)
    if not addrs:
        return {"addresses": 0, "written": 0, "ranges_failed": [], "registry_failed": 0}
    ranges, failed = load_ranges(get)
    rows, registry_failed = [], 0
    for addr in addrs:
        row = {"addr": addr, "asn": None, "as_name": None, "prefix": None, "provider": None, "region": None,
               "service": None, "registry_ok": True, "ranges_ok": not failed}
        p = provider_of(addr, ranges)
        if p:
            row["provider"], row["region"], row["service"] = p
        try:
            row.update(registry_of(addr, get))
        except Exception as e:
            registry_failed += 1
            row["registry_ok"] = False
            logger.warning("address owners: registry lookup failed: %s", e)
        rows.append(row)
        if pause_s:
            time.sleep(pause_s)
    written = store.upsert_address_owners(rows)
    return {"addresses": len(addrs), "written": written, "ranges_failed": failed, "registry_failed": registry_failed}


class AddressOwners:
    def __init__(self, store: Any, interval_s: float, now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
                 get: Callable[..., Any] = _get):
        self.store, self.interval_s, self.now, self.get = store, interval_s, now, get

    def run_forever(self) -> None:
        while True:
            try:
                logger.info("address owners: %s", run_once(self.store, self.now(), self.get))
            except Exception as e:
                logger.error("address owners run failed: %s", e)
            time.sleep(self.interval_s)


def main(argv: Optional[List[str]] = None, store: Any = None) -> int:
    p = argparse.ArgumentParser(prog="python -m address_owners", description=__doc__.split("\n\n")[0])
    p.add_argument("--since-days", type=float, default=LOOKBACK.days)
    args = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, stream=sys.stderr)
    if store is None:
        from unknown_parents import _postgres_store
        store = _postgres_store()
    print(json.dumps(run_once(store, datetime.now(timezone.utc), lookback=timedelta(days=args.since_days))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
