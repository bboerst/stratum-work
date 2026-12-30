import { describe, expect, it } from "vitest";
import {
  HOUR_MS,
  assembleCoinbaseIdentity,
  batchMissingHours,
  compilePoolTagRules,
  identifyCoinbaseTag,
  sanitizeRawTag,
  type HourConnectionSample,
  type PoolTagRule,
} from "../coinbaseIdentity";

/** Build a minimal valid synthetic coinbase (coinbase1 + en1 + en2 zeros + coinbase2) embedding `tagBytes` in scriptSig. */
function makeCoinbase(tagBytes: Buffer, en1Hex = "c0ffee01", en2Len = 4): {
  cb1: string;
  en1: string;
  en2: number;
  cb2: string;
} {
  // BIP34 height push (3 bytes: 0x03 40 42 0f = 1,000,000) + tagBytes + en1 + en2
  const heightPush = Buffer.from("0340420f", "hex");
  const en1Len = en1Hex.length / 2;
  const sigLen = heightPush.length + tagBytes.length + en1Len + en2Len;
  const cb1 = Buffer.concat([
    Buffer.from("01000000", "hex"), // version
    Buffer.from("01", "hex"), // 1 input
    Buffer.alloc(32, 0), // null prevout hash
    Buffer.from("ffffffff", "hex"), // null prevout index
    Buffer.from([sigLen]), // scriptSig length (< 0xfd)
    heightPush,
    tagBytes,
  ]).toString("hex");
  // sequence (ffffffff) + 1 output (50 BTC, OP_RETURN) + locktime (0)
  const cb2 = "ffffffff0100f2052a01000000016a00000000";
  return { cb1, en1: en1Hex, en2: en2Len, cb2 };
}

const SYNTHETIC_RULES: PoolTagRule[] = [
  { id: 1, name: "Pool Alpha", tags: ["/Alpha/", "AlphaMine"], regexes: [] },
  { id: 2, name: "Pool Beta", tags: ["/Beta/"], regexes: ["beta[_-]west\\d+"] },
  { id: 3, name: "Pool CJK", tags: ["测试矿池"], regexes: [] },
  { id: 4, name: "Bad Regex Pool", tags: ["/GoodTag/"], regexes: ["[invalid("] },
];

describe("compilePoolTagRules & identifyCoinbaseTag", () => {
  const matcher = compilePoolTagRules(SYNTHETIC_RULES);

  it("matches literal tags in pool id order and ignores malformed regexes safely", () => {
    const cb = makeCoinbase(Buffer.from("/Alpha/job-12345/", "ascii"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Alpha");
    expect(res.unparsed).toBe(false);
    expect(res.repaired).toBe(false);
  });

  it("falls back to regexes when no literal tag matches", () => {
    const cb = makeCoinbase(Buffer.from("region-beta_west04-node", "ascii"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Beta");
  });

  it("matches UTF-8 non-ASCII tags inside non-structural scriptSig payload bytes", () => {
    const cb = makeCoinbase(Buffer.from("测试矿池", "utf8"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool CJK");
  });

  it("returns null identity and sanitized plain-text rawTag when unmatched (XSS-safe text)", () => {
    const cb = makeCoinbase(Buffer.from("<script>alert(1)</script> custom-tag", "ascii"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBeNull();
    expect(res.rawTag).toBe("<script>alert(1)</script> custom-tag");
    expect(res.unparsed).toBe(false);
  });

  it("repairs stale extranonce2_length uniquely across 0..16", () => {
    // Build valid coinbase with en2 = 8, then pass wrong stored en2 = 4
    const cb = makeCoinbase(Buffer.from("/Alpha/repaired/", "ascii"), "aabbccdd", 8);
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, 4, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.identity).toBe("Pool Alpha");
  });

  it("marks corrupt/unparseable coinbases as unparsed instead of guessing", () => {
    const res = identifyCoinbaseTag("deadbeef", "0011", 4, "cafebabe", matcher);
    expect(res.ok).toBe(false);
    expect(res.identity).toBeNull();
    expect(res.unparsed).toBe(true);
  });

  it("does not read extranonce bytes as pool tags", () => {
    // Put ASCII "/Alpha/" ONLY inside extranonce1; scriptSig payload has only "/OtherPool/"
    const alphaHex = Buffer.from("/Alpha/", "ascii").toString("hex");
    const cb = makeCoinbase(Buffer.from("/OtherTag/", "ascii"), alphaHex, 4);
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBeNull();
    expect(res.rawTag).toContain("/OtherTag/");
    expect(res.rawTag).not.toContain("/Alpha/");
  });
});

describe("sanitizeRawTag", () => {
  it("strips control characters, collapses spaces, and caps length", () => {
    expect(sanitizeRawTag("  hello\x00\x07\nworld  ")).toBe("hello world");
    expect(sanitizeRawTag("   \x01\x02  ")).toBeNull();
    const long = "A".repeat(120);
    const out = sanitizeRawTag(long, 80);
    expect(out?.length).toBe(80);
    expect(out?.endsWith("…")).toBe(true);
  });
});

describe("assembleCoinbaseIdentity", () => {
  const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const T_END = T0 + 12 * HOUR_MS;

  it("merges adjacent same-identity hours into run-length segments while preserving empty-bucket gaps", () => {
    const samples: HourConnectionSample[] = [
      {
        source_id: 1, feed: "Feed Alpha", site: "site-a", replica: "a", hour_ms: T0,
        entries: [{ from_ms: T0 + 1000, to_ms: T0 + 3500_000, count: 10, identity: "Pool Alpha", raw_tag: "/Alpha/" }],
      },
      {
        source_id: 1, feed: "Feed Alpha", site: "site-a", replica: "a", hour_ms: T0 + HOUR_MS,
        entries: [{ from_ms: T0 + HOUR_MS + 1000, to_ms: T0 + 2 * HOUR_MS - 1000, count: 12, identity: "Pool Alpha", raw_tag: "/Alpha/" }],
      },
      // Hours 2 and 3 empty (gap!) -> Hour 4 resumes Pool Alpha as a distinct segment
      {
        source_id: 1, feed: "Feed Alpha", site: "site-a", replica: "a", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 1000, to_ms: T0 + 5 * HOUR_MS - 1000, count: 8, identity: "Pool Alpha", raw_tag: "/Alpha/" }],
      },
    ];

    const res = assembleCoinbaseIdentity(samples, T0, T_END, 12, {
      earliestMs: T0,
      tipHeight: 900_000,
      complete: true,
      hoursLoaded: 12,
      hoursTotal: 12,
    });

    expect(res.feeds).toHaveLength(1);
    const feed = res.feeds[0];
    expect(feed.changed).toBe(false);
    expect(feed.switches).toBe(0);
    expect(feed.connections).toHaveLength(1);
    expect(feed.connections[0].segments).toHaveLength(2);
    expect(feed.connections[0].segments[0].count).toBe(22);
    expect(feed.connections[0].segments[1].count).toBe(8);
    expect(res.bucket_switches.every((n) => n === 0)).toBe(true);
  });

  it("counts simultaneous cross-feed switches in bucket_switches and detects per-connection splits", () => {
    const samples: HourConnectionSample[] = [
      // Feed One switches Pool Alpha -> Pool Beta at hour 4 on replica a, while replica b stays Pool Alpha (split!)
      {
        source_id: 1, feed: "Feed One", site: "site-a", replica: "a", hour_ms: T0 + 3 * HOUR_MS,
        entries: [{ from_ms: T0 + 3 * HOUR_MS + 100, to_ms: T0 + 4 * HOUR_MS - 100, count: 5, identity: "Pool Alpha", raw_tag: null }],
      },
      {
        source_id: 1, feed: "Feed One", site: "site-a", replica: "a", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 100, to_ms: T0 + 5 * HOUR_MS - 100, count: 5, identity: "Pool Beta", raw_tag: null }],
      },
      {
        source_id: 2, feed: "Feed One", site: "site-a", replica: "b", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 100, to_ms: T0 + 5 * HOUR_MS - 100, count: 5, identity: "Pool Alpha", raw_tag: null }],
      },
      // Feed Two ALSO switches Pool Gamma -> Pool Beta at hour 4 (simultaneous!)
      {
        source_id: 3, feed: "Feed Two", site: "site-a", replica: "a", hour_ms: T0 + 3 * HOUR_MS,
        entries: [{ from_ms: T0 + 3 * HOUR_MS + 100, to_ms: T0 + 4 * HOUR_MS - 100, count: 7, identity: "Pool Gamma", raw_tag: null }],
      },
      {
        source_id: 3, feed: "Feed Two", site: "site-a", replica: "a", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 100, to_ms: T0 + 5 * HOUR_MS - 100, count: 7, identity: "Pool Beta", raw_tag: null }],
      },
      // Feed Three has unmatched & unparsed templates
      {
        source_id: 4, feed: "Feed Three", site: "site-b", replica: "a", hour_ms: T0 + 2 * HOUR_MS,
        entries: [
          { from_ms: T0 + 2 * HOUR_MS + 100, to_ms: T0 + 2 * HOUR_MS + 1000, count: 3, identity: null, raw_tag: "mystery-tag" },
          { from_ms: T0 + 2 * HOUR_MS + 2000, to_ms: T0 + 2 * HOUR_MS + 3000, count: 2, identity: null, raw_tag: null, unparsed: true },
        ],
      },
    ];

    const res = assembleCoinbaseIdentity(samples, T0, T_END, 12, {
      earliestMs: T0,
      tipHeight: 900_000,
      complete: true,
      hoursLoaded: 12,
      hoursTotal: 12,
    });

    // Hour 4 had BOTH Feed One and Feed Two switching!
    expect(res.bucket_switches[4]).toBe(2);
    const f1 = res.feeds.find((f) => f.feed === "Feed One")!;
    expect(f1.switches).toBe(1);
    expect(f1.split).toBe(true);
    expect(f1.changed).toBe(true);
    expect(f1.identities).toEqual(["Pool Alpha", "Pool Beta"]);

    const f2 = res.feeds.find((f) => f.feed === "Feed Two")!;
    expect(f2.switches).toBe(1);
    expect(f2.split).toBe(false);
    expect(f2.changed).toBe(true);

    const f3 = res.feeds.find((f) => f.feed === "Feed Three")!;
    expect(f3.unmatched_templates).toBe(3);
    expect(f3.unparsed_templates).toBe(2);
    expect(f3.connections[0].segments.find((s) => !s.unparsed)?.raw_tag).toBe("mystery-tag");
  });
});

describe("batchMissingHours", () => {
  it("batches recent hours in small slices and older hours in 24h slices, newest-first", () => {
    const cutoff = 500_000;
    const hours: number[] = [];
    for (let h = cutoff - 30; h <= cutoff + 5; h++) hours.push(h);
    const batches = batchMissingHours(hours, cutoff, 3, 24);
    // Newest first: [cutoff+3..cutoff+5], [cutoff..cutoff+2], [cutoff-24..cutoff-1], [cutoff-30..cutoff-25]
    expect(batches).toEqual([
      [cutoff + 3, cutoff + 5],
      [cutoff, cutoff + 2],
      [cutoff - 24, cutoff - 1],
      [cutoff - 30, cutoff - 25],
    ]);
  });
});
