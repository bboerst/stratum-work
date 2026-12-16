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


AWS = {"prefixes": [{"ip_prefix": "3.0.0.0/8", "region": "GLOBAL", "service": "AMAZON"},
                    {"ip_prefix": "3.5.0.0/16", "region": "us-east-1", "service": "AMAZON"},
                    {"ip_prefix": "3.5.0.0/16", "region": "us-east-1", "service": "EC2"}],
       "ipv6_prefixes": [{"ipv6_prefix": "2600:1f00::/24", "region": "us-east-1", "service": "EC2"}]}
GCP = {"prefixes": [{"ipv4Prefix": "34.0.0.0/15", "service": "Google Cloud", "scope": "us-east1"}]}
ORACLE = {"regions": [{"region": "eu-frankfurt-1", "cidrs": [{"cidr": "130.61.0.0/16", "tags": ["OCI"]}]}]}
RIPE = {"198.51.100.7": {"data": {"announced": True, "resource": "198.51.100.0/24",
                                  "asns": [{"asn": 64500, "holder": "EXAMPLE-NET"}]}},
        "3.5.1.2": {"data": {"announced": True, "resource": "3.5.0.0/16", "asns": [{"asn": 14618, "holder": "AMAZON-AES"}]}},
        "203.0.113.9": {"data": {"announced": False, "asns": []}}}


def fake_get(url, params=None):
    if url == ao.AWS_URL:
        return Resp(AWS)
    if url == ao.GCP_URL:
        return Resp(GCP)
    if url == ao.CLOUDFLARE_URLS[0]:
        return Resp(text="198.51.100.0/24\n")
    if url == ao.CLOUDFLARE_URLS[1]:
        return Resp(text="2001:db8::/32\n")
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
        self.assertEqual(ao.provider_of("3.5.1.2", ranges), ("AWS", "us-east-1", "EC2"))
        self.assertEqual(ao.provider_of("3.9.0.1", ranges), ("AWS", "GLOBAL", "AMAZON"))
        self.assertEqual(ao.provider_of("34.1.0.1", ranges), ("Google Cloud", "us-east1", "Google Cloud"))
        self.assertEqual(ao.provider_of("2600:1f00::5", ranges), ("AWS", "us-east-1", "EC2"))
        self.assertIsNone(ao.provider_of("192.0.2.1", ranges))

    def test_oracle_and_cloudflare_parsing(self):
        self.assertEqual(ao.provider_of("130.61.2.3", ao.parse_oracle(ORACLE)), ("Oracle Cloud", "eu-frankfurt-1", "OCI"))
        self.assertEqual(ao.provider_of("198.51.100.7", ao.parse_cloudflare("# c\n198.51.100.0/24\n")),
                         ("Cloudflare", None, None))

    def test_run_once_writes_every_address_and_survives_a_failed_source(self):
        store = Store(["198.51.100.7", "3.5.1.2", "203.0.113.9", None])
        now = datetime(2026, 12, 16, tzinfo=timezone.utc)
        out = ao.run_once(store, now, get=fake_get, pause_s=0)
        self.assertEqual(store.since, now - timedelta(days=7))
        self.assertEqual(out, {"addresses": 3, "written": 3, "ranges_failed": ["Oracle Cloud"], "registry_failed": 0})
        by = {r["addr"]: r for r in store.rows}
        self.assertEqual((by["198.51.100.7"]["provider"], by["198.51.100.7"]["asn"], by["198.51.100.7"]["as_name"],
                          by["198.51.100.7"]["prefix"]), ("Cloudflare", 64500, "EXAMPLE-NET", "198.51.100.0/24"))
        self.assertEqual((by["3.5.1.2"]["provider"], by["3.5.1.2"]["region"], by["3.5.1.2"]["service"],
                          by["3.5.1.2"]["asn"]), ("AWS", "us-east-1", "EC2", 14618))
        self.assertEqual((by["203.0.113.9"]["provider"], by["203.0.113.9"]["asn"]), (None, None))

    def test_registry_failure_leaves_the_registry_fields_empty(self):
        def get(url, params=None):
            if url == ao.RIPE_URL:
                raise TimeoutError("slow")
            return fake_get(url, params)
        store = Store(["3.5.1.2"])
        out = ao.run_once(store, datetime(2026, 12, 16, tzinfo=timezone.utc), get=get, pause_s=0)
        self.assertEqual(out["registry_failed"], 1)
        self.assertEqual((store.rows[0]["provider"], store.rows[0]["asn"]), ("AWS", None))

    def test_no_addresses_fetches_nothing(self):
        def get(url, params=None):
            raise AssertionError("fetched")
        self.assertEqual(ao.run_once(Store([]), datetime(2026, 12, 16, tzinfo=timezone.utc), get=get)["addresses"], 0)


if __name__ == "__main__":
    unittest.main()
