#!/usr/bin/env python3
"""Compare dependency vulnerability scan reports (PR vs base) and fail on new findings.

Used by .github/workflows/vuln.yml on pull requests:

    new_dep_vulns.py govulncheck PR.json [BASE.json] --component NAME [--summary FILE]
    new_dep_vulns.py npm-audit   PR.json [BASE.json] --component NAME [--min-severity high] [--summary FILE]

Only findings present in the PR and absent in the base count as new, matching the "new vs main" rule in
.github/scripts/new_vulns.py: pre-existing findings on the base branch are reported in the summary without blocking
unrelated PRs, while any PR that introduces a new reachable Go vulnerability or a new high/critical npm advisory
fails the check. Without BASE.json (e.g. a newly added module), every finding counts as new.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

NPM_SEVERITIES = ("critical", "high", "moderate", "low", "info")


def _parse_json_stream(text: str, source: str) -> list[dict]:
    """Parse govulncheck's stream of concatenated JSON objects."""
    dec = json.JSONDecoder()
    objs: list[dict] = []
    i, n = 0, len(text)
    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        try:
            obj, i = dec.raw_decode(text, i)
        except json.JSONDecodeError as exc:
            raise ValueError(f"{source}: invalid JSON stream: {exc}") from exc
        if not isinstance(obj, dict):
            raise ValueError(f"{source}: expected JSON object, got {type(obj).__name__}")
        objs.append(obj)
    return objs


def _format_go_symbol(frame: dict) -> str:
    pkg = frame.get("package") or ""
    fn = frame.get("function") or ""
    recv = frame.get("receiver") or ""
    sym = f"{recv}.{fn}" if recv else fn
    return f"{pkg}.{sym}" if pkg and sym else (sym or pkg)


def _format_go_callsite(trace: list[dict]) -> str:
    """Short human-readable trace summary: caller -> vulnerable symbol."""
    if not trace:
        return ""
    leaf = _format_go_symbol(trace[0])
    if len(trace) == 1:
        return leaf
    root = trace[-1]
    pos = root.get("position") or {}
    loc = f"{pos['filename']}:{pos['line']}" if pos.get("filename") and pos.get("line") else _format_go_symbol(root)
    return f"{loc} -> {leaf}"


def parse_govulncheck(text: str, source: str = "<input>") -> dict[tuple[str, str], dict]:
    """Extract reachable (symbol-level) findings from `govulncheck -format json ./...` output.

    Keyed by (osv_id, module) so a routine module bump that still shares a pre-existing OSV isn't misclassified as
    new, while any newly reached advisory or newly affected module fails the PR.
    """
    objs = _parse_json_stream(text, source)
    if not any("config" in o for o in objs):
        raise ValueError(f"{source}: missing govulncheck config record (incomplete or failed scan)")

    osvs: dict[str, dict] = {}
    for obj in objs:
        if "osv" in obj and isinstance(obj["osv"], dict):
            oid = obj["osv"].get("id")
            if oid:
                osvs[oid] = obj["osv"]

    findings: dict[tuple[str, str], dict] = {}
    for obj in objs:
        f = obj.get("finding")
        if not isinstance(f, dict):
            continue
        trace = f.get("trace") or []
        # Symbol-level (called) findings have a `function` in the leaf frame; package/module-only findings do not.
        if not trace or not trace[0].get("function"):
            continue
        oid = f.get("osv") or ""
        if not oid:
            continue
        leaf = trace[0]
        module = leaf.get("module") or ""
        version = leaf.get("version") or ""
        fixed = f.get("fixed_version") or ""
        osv = osvs.get(oid) or {}
        callsite = _format_go_callsite(trace)
        key = (oid, module)
        existing = findings.get(key)
        if existing is None or len(trace) < existing["_trace_len"]:
            findings[key] = {
                "id": oid,
                "module": module,
                "found": version,
                "fixed": fixed,
                "summary": (osv.get("summary") or "").strip(),
                "aliases": osv.get("aliases") or [],
                "url": f"https://pkg.go.dev/vuln/{oid}",
                "trace": callsite,
                "_trace_len": len(trace),
            }
    return findings


def compare_govulncheck(pr_text: str, base_text: str | None) -> tuple[list[dict], list[dict], int]:
    pr_f = parse_govulncheck(pr_text, "PR")
    base_f = parse_govulncheck(base_text, "base") if base_text is not None else {}
    new = [pr_f[k] for k in sorted(pr_f) if k not in base_f]
    existing = [pr_f[k] for k in sorted(pr_f) if k in base_f]
    fixed = sum(1 for k in base_f if k not in pr_f)
    return new, existing, fixed


def _format_npm_fix(fix: object) -> str:
    if isinstance(fix, dict):
        name = fix.get("name") or ""
        ver = fix.get("version") or ""
        major = " (major)" if fix.get("isSemVerMajor") else ""
        return f"`{name}@{ver}`{major}" if name and ver else "yes"
    return "yes" if fix else "no"


def _npm_advisory_id(entry: dict, pkg: str) -> str:
    url = entry.get("url") or ""
    if url:
        tail = url.rstrip("/").rsplit("/", 1)[-1]
        if tail.startswith(("GHSA-", "CVE-")):
            return tail
    if entry.get("source") is not None:
        return f"npm-{entry['source']}"
    return entry.get("title") or pkg


def parse_npm_audit(text: str, min_severity: str = "high", source: str = "<input>") -> dict[tuple[str, str], dict]:
    """Extract direct advisories at or above `min_severity` from `npm audit --json` (auditReportVersion 2)."""
    if min_severity not in NPM_SEVERITIES:
        raise ValueError(f"unknown npm severity: {min_severity!r}")
    allowed = set(NPM_SEVERITIES[: NPM_SEVERITIES.index(min_severity) + 1])

    try:
        report = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{source}: invalid JSON: {exc}") from exc
    if not isinstance(report, dict):
        raise ValueError(f"{source}: expected JSON object")
    if "error" in report:
        err = report["error"]
        msg = err.get("summary") or err.get("code") or str(err) if isinstance(err, dict) else str(err)
        raise ValueError(f"{source}: npm audit failed: {msg}")
    if report.get("auditReportVersion") != 2:
        raise ValueError(f"{source}: expected auditReportVersion 2, got {report.get('auditReportVersion')!r}")

    findings: dict[tuple[str, str], dict] = {}
    vulns = report.get("vulnerabilities") or {}
    for pkg_name, vuln in vulns.items():
        if not isinstance(vuln, dict):
            continue
        fix_str = _format_npm_fix(vuln.get("fixAvailable"))
        for via in vuln.get("via") or []:
            # String entries point to transitive dependencies; only dict entries carry the root advisory.
            if not isinstance(via, dict):
                continue
            sev = (via.get("severity") or vuln.get("severity") or "").lower()
            if sev not in allowed:
                continue
            pkg = via.get("name") or pkg_name
            adv_id = _npm_advisory_id(via, pkg)
            key = (adv_id, pkg)
            findings.setdefault(
                key,
                {
                    "id": adv_id,
                    "pkg": pkg,
                    "severity": sev,
                    "range": via.get("range") or vuln.get("range") or "",
                    "fix": fix_str,
                    "title": (via.get("title") or "").strip(),
                    "url": via.get("url") or "",
                },
            )
    return findings


def compare_npm_audit(
    pr_text: str, base_text: str | None, min_severity: str = "high"
) -> tuple[list[dict], list[dict], int]:
    pr_f = parse_npm_audit(pr_text, min_severity=min_severity, source="PR")
    base_f = parse_npm_audit(base_text, min_severity=min_severity, source="base") if base_text is not None else {}

    def sort_key(k: tuple[str, str]) -> tuple[int, tuple[str, str]]:
        return (NPM_SEVERITIES.index(pr_f[k]["severity"]), k)

    new = [pr_f[k] for k in sorted(pr_f, key=sort_key) if k not in base_f]
    existing = [pr_f[k] for k in sorted(pr_f, key=sort_key) if k in base_f]
    fixed = sum(1 for k in base_f if k not in pr_f)
    return new, existing, fixed


def _md_escape(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ").strip()


def format_govulncheck_summary(component: str, new: list[dict], existing: list[dict], fixed: int, has_base: bool) -> str:
    total = len(new) + len(existing)
    base = "base" if has_base else "nothing (no base module)"
    lines = [f"### govulncheck: `{component}`", ""]
    lines.append(
        f"{total} reachable vulnerability(ies) in this PR; **{len(new)} new** compared with {base}"
        + (f", {fixed} fixed by this PR" if has_base else "")
        + "."
    )
    if new:
        lines += ["", "| Vulnerability | Module | Found | Fixed in | Summary |", "|---|---|---|---|---|"]
        for f in new:
            vid = f"[{f['id']}]({f['url']})"
            summary = _md_escape(f["summary"])
            if f["trace"]:
                summary = f"{summary} (`{_md_escape(f['trace'])}`)" if summary else f"`{_md_escape(f['trace'])}`"
            lines.append(
                f"| {vid} | `{_md_escape(f['module'])}` | `{_md_escape(f['found'])}` | "
                f"`{_md_escape(f['fixed'] or 'none')}` | {summary} |"
            )
    elif existing:
        ids = ", ".join(f"[{f['id']}]({f['url']})" for f in existing)
        lines += ["", f"Already on base: {ids}."]
    return "\n".join(lines) + "\n"


def format_npm_summary(
    component: str, new: list[dict], existing: list[dict], fixed: int, has_base: bool, min_severity: str
) -> str:
    total = len(new) + len(existing)
    base = "base" if has_base else "nothing (no base lockfile)"
    lines = [f"### npm audit: `{component}`", ""]
    lines.append(
        f"{total} {min_severity}+ vulnerability(ies) in this PR; **{len(new)} new** compared with {base}"
        + (f", {fixed} fixed by this PR" if has_base else "")
        + "."
    )
    if new:
        lines += ["", "| Severity | Advisory | Package | Range | Fix | Title |", "|---|---|---|---|---|---|"]
        for f in new:
            vid = f"[{f['id']}]({f['url']})" if f["url"] else f["id"]
            lines.append(
                f"| {f['severity'].upper()} | {vid} | `{_md_escape(f['pkg'])}` | "
                f"`{_md_escape(f['range'])}` | {f['fix']} | {_md_escape(f['title'])} |"
            )
    elif existing:
        ids = ", ".join(f"[{f['id']}]({f['url']})" if f["url"] else f["id"] for f in existing)
        lines += ["", f"Already on base: {ids}."]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Fail a PR when govulncheck or npm audit finds new vulnerabilities.")
    ap.add_argument("tool", choices=("govulncheck", "npm-audit"))
    ap.add_argument("pr", help="PR JSON report file")
    ap.add_argument("base", nargs="?", help="base branch JSON report file (optional)")
    ap.add_argument("--component", required=True)
    ap.add_argument("--min-severity", default="high", choices=NPM_SEVERITIES, help="npm-audit minimum severity")
    ap.add_argument("--summary", help="append Markdown summary to this file")
    args = ap.parse_args(argv)

    pr_text = Path(args.pr).read_text(encoding="utf-8")
    base_text = Path(args.base).read_text(encoding="utf-8") if args.base else None

    if args.tool == "govulncheck":
        new, existing, fixed = compare_govulncheck(pr_text, base_text)
        text = format_govulncheck_summary(args.component, new, existing, fixed, base_text is not None)
    else:
        new, existing, fixed = compare_npm_audit(pr_text, base_text, min_severity=args.min_severity)
        text = format_npm_summary(args.component, new, existing, fixed, base_text is not None, args.min_severity)

    print(text)
    if args.summary:
        with open(args.summary, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")

    if new:
        detail = ", ".join(
            f"{f['id']} ({f.get('module') or f.get('pkg')})" for f in new[:10]
        )
        print(
            f"::error::{args.component}: {len(new)} new {args.tool} finding(s): {detail}",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
