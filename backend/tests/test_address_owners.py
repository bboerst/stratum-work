import pathlib
import sys
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import address_owners as ao  # noqa: E402


class Resp:
    def __init__(self, doc=None, text=""):
        self.doc, self.text = doc, text

    def json(self):
        return self.doc


# documentation address ranges only (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32)
AWS = {"prefixes": [{"ip_prefix": "192.0.2.0/24", "region": "GLOBAL", "service": "AMAZON"},
                    {"ip_prefix": "192.0.2.0/25", "region": "us-east-1", "service": "AMAZON"},
                    {"ip_prefix": "192.0.2.0/25", "region": "us-east-1", "service": "EC2"}],
       "ipv6_prefixes": [{"ipv6_prefix": "2001:db8:1::/48", "region": "us-east-1", "service": "EC2"}]}
GCP = {"prefixes": [{"ipv4Prefix": "198.51.100.0/25", "service": "Google Cloud", "scope": "us-east1"}]}
ORACLE = {"regions": [{"region": "eu-frankfurt-1", "cidrs": [{"cidr": "198.51.100.128/25", "tags": ["OCI"]}]}]}
RIPE = {"203.0.113.7": {"data": {"announced": True, "resource": "203.0.113.0/24",
                                 "asns": [{"asn": 64500, "holder": "EXAMPLE-NET"}]}},
        "192.0.2.5": {"data": {"announced": True, "resource": "192.0.2.0/24", "asns": [{"asn": 64501, "holder": "EXAMPLE-CLOUD"}]}},
        "198.51.100.200": {"data": {"announced": False, "asns": []}}}


def fake_get(url, params=None):
    if url == ao.AWS_URL:
        return Resp(AWS)
    if url == ao.GCP_URL:
        return Resp(GCP)
    if url == ao.CLOUDFLARE_URLS[0]:
        return Resp(text="203.0.113.0/24\n")
    if url == ao.CLOUDFLARE_URLS[1]:
        return Resp(text="2001:db8:2::/48\n")
    if url == ao.ORACLE_URL:
        raise ConnectionError("down")
    if url == ao.RIPE_URL:
        return Resp(RIPE[params["resource"]])
    raise AssertionError(url)


class Store:
    def __init__(self, addrs):
        self.addrs, self.rows, self.since = addrs, None, None

    def connection_addresses(self, since):
        self.since = since
        return self.addrs

    def upsert_address_owners(self, rows):
        self.rows = rows
        return len(rows)


class AddressOwnerTests(unittest.TestCase):
    def test_most_specific_range_and_named_aws_service_win(self):
        ranges = ao.parse_aws(AWS) + ao.parse_gcp(GCP)
        self.assertEqual(ao.provider_of("192.0.2.5", ranges), ("AWS", "us-east-1", "EC2"))
        self.assertEqual(ao.provider_of("192.0.2.200", ranges), ("AWS", "GLOBAL", "AMAZON"))
        self.assertEqual(ao.provider_of("198.51.100.5", ranges), ("Google Cloud", "us-east1", "Google Cloud"))
        self.assertEqual(ao.provider_of("2001:db8:1::5", ranges), ("AWS", "us-east-1", "EC2"))
        self.assertIsNone(ao.provider_of("2001:db8:9::1", ranges))
        self.assertIsNone(ao.provider_of("203.0.113.7", ranges))

    def test_oracle_and_cloudflare_parsing(self):
        self.assertEqual(ao.provider_of("198.51.100.130", ao.parse_oracle(ORACLE)), ("Oracle Cloud", "eu-frankfurt-1", "OCI"))
        self.assertEqual(ao.provider_of("203.0.113.7", ao.parse_cloudflare("# c\n203.0.113.0/24\n")),
                         ("Cloudflare", None, None))

    def test_run_once_writes_every_address_and_survives_a_failed_source(self):
        store = Store(["203.0.113.7", "192.0.2.5", "198.51.100.200", None])
        now = datetime(2026, 12, 16, tzinfo=timezone.utc)
        out = ao.run_once(store, now, get=fake_get, pause_s=0)
        self.assertEqual(store.since, now - timedelta(days=7))
        self.assertEqual(out, {"addresses": 3, "written": 3, "ranges_failed": ["Oracle Cloud"], "registry_failed": 0})
        by = {r["addr"]: r for r in store.rows}
        self.assertEqual((by["203.0.113.7"]["provider"], by["203.0.113.7"]["asn"], by["203.0.113.7"]["as_name"],
                          by["203.0.113.7"]["prefix"]), ("Cloudflare", 64500, "EXAMPLE-NET", "203.0.113.0/24"))
        self.assertEqual((by["192.0.2.5"]["provider"], by["192.0.2.5"]["region"], by["192.0.2.5"]["service"],
                          by["192.0.2.5"]["asn"]), ("AWS", "us-east-1", "EC2", 64501))
        # in Oracle's range, but Oracle's list didn't load: no provider; not announced: no AS
        self.assertEqual((by["198.51.100.200"]["provider"], by["198.51.100.200"]["asn"]), (None, None))
        # a provider's ranges failed: every row keeps its stored provider; the registry answered for all
        self.assertEqual({(r["ranges_ok"], r["registry_ok"]) for r in store.rows}, {(False, True)})

    def test_registry_failure_marks_the_row_to_keep_stored_registry_fields(self):
        def get(url, params=None):
            if url == ao.RIPE_URL:
                raise TimeoutError("slow")
            return fake_get(url, params)
        store = Store(["192.0.2.5"])
        out = ao.run_once(store, datetime(2026, 12, 16, tzinfo=timezone.utc), get=get, pause_s=0)
        self.assertEqual(out["registry_failed"], 1)
        self.assertEqual((store.rows[0]["provider"], store.rows[0]["asn"]), ("AWS", None))
        # the store keeps this row's stored registry fields (and its provider: fake_get fails Oracle's list)
        self.assertEqual((store.rows[0]["registry_ok"], store.rows[0]["ranges_ok"]), (False, False))

    def test_no_addresses_fetches_nothing(self):
        def get(url, params=None):
            raise AssertionError("fetched")
        self.assertEqual(ao.run_once(Store([]), datetime(2026, 12, 16, tzinfo=timezone.utc), get=get)["addresses"], 0)


if __name__ == "__main__":
    unittest.main()
