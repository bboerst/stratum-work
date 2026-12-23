import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import new_dep_vulns  # noqa: E402


def go_stream(*records) -> str:
    base = [{"config": {"protocol_version": "v1.0.0", "scanner_name": "govulncheck"}}]
    return "\n".join(json.dumps(r) for r in base + list(records)) + "\n"


def go_osv(oid: str, summary: str = "vuln summary") -> dict:
    return {"osv": {"id": oid, "summary": summary, "aliases": []}}


def go_finding(oid: str, module: str, version: str, fixed: str, *, pkg: str = "", fn: str = "") -> dict:
    leaf = {"module": module, "version": version}
    if pkg:
        leaf["package"] = pkg
    if fn:
        leaf["function"] = fn
    trace = [leaf]
    if fn:
        trace.append(
            {
                "module": "example.com/app",
                "package": "example.com/app",
                "function": "main",
                "position": {"filename": "main.go", "line": 42},
            }
        )
    return {"finding": {"osv": oid, "fixed_version": fixed, "trace": trace}}


def npm_report(vulns: dict | None = None) -> str:
    return json.dumps({"auditReportVersion": 2, "vulnerabilities": vulns or {}})


def npm_advisory(pkg: str, sev: str, ghsa: str, title: str = "advisory", rng: str = "<1.0.0") -> dict:
    return {
        "name": pkg,
        "severity": sev,
        "via": [
            {
                "source": 1001,
                "name": pkg,
                "dependency": pkg,
                "title": title,
                "url": f"https://github.com/advisories/{ghsa}",
                "severity": sev,
                "range": rng,
            }
        ],
        "fixAvailable": True,
    }


class GoVulncheckTests(unittest.TestCase):
    def test_only_symbol_level_reachable_findings_count(self):
        report = go_stream(
            go_osv("GO-2026-0001", "called"),
            go_osv("GO-2026-0002", "imported only"),
            go_osv("GO-2026-0003", "required only"),
            go_finding("GO-2026-0001", "stdlib", "v1.27.4", "v1.27.5", pkg="encoding/json", fn="Unmarshal"),
            go_finding("GO-2026-0002", "stdlib", "v1.27.4", "v1.27.5", pkg="mime/multipart"),
            go_finding("GO-2026-0003", "golang.org/x/sys", "v0.51.0", "v0.52.0"),
        )
        parsed = new_dep_vulns.parse_govulncheck(report)
        self.assertEqual(list(parsed.keys()), [("GO-2026-0001", "stdlib")])
        self.assertEqual(parsed[("GO-2026-0001", "stdlib")]["trace"], "main.go:42 -> encoding/json.Unmarshal")

    def test_new_vs_base_and_fixed_count(self):
        base = go_stream(
            go_osv("GO-2026-0001"),
            go_osv("GO-2026-0002"),
            go_finding("GO-2026-0001", "stdlib", "v1.27.4", "v1.27.5", pkg="encoding/json", fn="Unmarshal"),
            go_finding("GO-2026-0002", "golang.org/x/text", "v0.44.0", "v0.45.0", pkg="golang.org/x/text/norm", fn="Form"),
        )
        pr = go_stream(
            go_osv("GO-2026-0001"),
            go_osv("GO-2026-0003"),
            go_finding("GO-2026-0001", "stdlib", "v1.27.4", "v1.27.5", pkg="encoding/json", fn="Unmarshal"),
            go_finding("GO-2026-0003", "stdlib", "v1.27.4", "v1.27.5", pkg="net/http", fn="Get"),
        )
        new, existing, fixed = new_dep_vulns.compare_govulncheck(pr, base)
        self.assertEqual([f["id"] for f in new], ["GO-2026-0003"])
        self.assertEqual([f["id"] for f in existing], ["GO-2026-0001"])
        self.assertEqual(fixed, 1)

    def test_missing_config_raises(self):
        with self.assertRaises(ValueError):
            new_dep_vulns.parse_govulncheck("{}")

    def test_cli_exit_codes(self):
        base = go_stream(
            go_osv("GO-2026-0001"),
            go_finding("GO-2026-0001", "stdlib", "v1.27.4", "v1.27.5", pkg="encoding/json", fn="Unmarshal"),
        )
        pr_same = base
        pr_new = go_stream(
            go_osv("GO-2026-0001"),
            go_osv("GO-2026-0002"),
            go_finding("GO-2026-0001", "stdlib", "v1.27.4", "v1.27.5", pkg="encoding/json", fn="Unmarshal"),
            go_finding("GO-2026-0002", "stdlib", "v1.27.4", "v1.27.5", pkg="net/http", fn="Get"),
        )
        with tempfile.TemporaryDirectory() as d:
            p, b = Path(d) / "pr.json", Path(d) / "base.json"
            b.write_text(base, encoding="utf-8")
            p.write_text(pr_same, encoding="utf-8")
            self.assertEqual(new_dep_vulns.main(["govulncheck", str(p), str(b), "--component", "collector-go"]), 0)
            p.write_text(pr_new, encoding="utf-8")
            self.assertEqual(new_dep_vulns.main(["govulncheck", str(p), str(b), "--component", "collector-go"]), 1)


class NpmAuditTests(unittest.TestCase):
    def test_filters_by_min_severity_and_skips_transitive_strings(self):
        rep = npm_report(
            {
                "leaf-high": npm_advisory("leaf-high", "high", "GHSA-aaaa-bbbb-cccc"),
                "leaf-mod": npm_advisory("leaf-mod", "moderate", "GHSA-1111-2222-3333"),
                "parent": {"name": "parent", "severity": "high", "via": ["leaf-high"], "fixAvailable": True},
            }
        )
        parsed = new_dep_vulns.parse_npm_audit(rep, min_severity="high")
        self.assertEqual(list(parsed.keys()), [("GHSA-aaaa-bbbb-cccc", "leaf-high")])

    def test_new_vs_base_and_no_base(self):
        base = npm_report({"a": npm_advisory("a", "high", "GHSA-aaaa-0000-0001")})
        pr = npm_report(
            {
                "a": npm_advisory("a", "high", "GHSA-aaaa-0000-0001"),
                "b": npm_advisory("b", "critical", "GHSA-bbbb-0000-0002"),
            }
        )
        new, existing, fixed = new_dep_vulns.compare_npm_audit(pr, base, min_severity="high")
        self.assertEqual([f["id"] for f in new], ["GHSA-bbbb-0000-0002"])
        self.assertEqual([f["id"] for f in existing], ["GHSA-aaaa-0000-0001"])
        self.assertEqual(fixed, 0)

        new_all, existing_all, _ = new_dep_vulns.compare_npm_audit(pr, None, min_severity="high")
        self.assertEqual([f["id"] for f in new_all], ["GHSA-bbbb-0000-0002", "GHSA-aaaa-0000-0001"])
        self.assertEqual(existing_all, [])

    def test_error_payload_raises(self):
        with self.assertRaises(ValueError):
            new_dep_vulns.parse_npm_audit(json.dumps({"error": {"code": "ENOTFOUND", "summary": "network error"}}))

    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as d:
            p, b = Path(d) / "pr.json", Path(d) / "base.json"
            b.write_text(npm_report(), encoding="utf-8")
            p.write_text(npm_report({"m": npm_advisory("m", "moderate", "GHSA-0000-0000-0001")}), encoding="utf-8")
            self.assertEqual(
                new_dep_vulns.main(["npm-audit", str(p), str(b), "--component", "web", "--min-severity", "high"]), 0
            )
            p.write_text(npm_report({"h": npm_advisory("h", "high", "GHSA-0000-0000-0002")}), encoding="utf-8")
            self.assertEqual(
                new_dep_vulns.main(["npm-audit", str(p), str(b), "--component", "web", "--min-severity", "high"]), 1
            )


if __name__ == "__main__":
    unittest.main()
