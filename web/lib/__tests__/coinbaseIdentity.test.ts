import { afterEach, describe, expect, it, vi } from "vitest";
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
import { resetConnectionMaskForTests } from "../connectionMask";
import { redactCoinbasePartsForIdentity } from "../db/coinbase-identity";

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
  { id: 3, name: "Pool CJK", tags: ["测试矿池", "/测试池 testpool.example/"], regexes: [] },
  { id: 4, name: "Pool Fish", tags: ["🐟"], regexes: [] },
  { id: 5, name: "Pool Slash", tags: ["/slush-synth/"], regexes: [] },
  { id: 6, name: "Bad Regex Pool", tags: ["/GoodTag/"], regexes: ["[invalid("] },
];

describe("compilePoolTagRules & identifyCoinbaseTag", () => {
  const matcher = compilePoolTagRules(SYNTHETIC_RULES);

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConnectionMaskForTests();
  });

  it("matches literal tags in pool id order, drops rawTag on match, and ignores malformed regexes safely", () => {
    const cb = makeCoinbase(Buffer.from("/Alpha/job-12345/", "ascii"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Alpha");
    expect(res.rawTag).toBeNull();
    expect(res.unparsed).toBe(false);
    expect(res.repaired).toBe(false);
  });

  it("falls back to regexes when no literal tag matches", () => {
    const cb = makeCoinbase(Buffer.from("region-beta_west04-node", "ascii"));
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Beta");
    expect(res.rawTag).toBeNull();
  });

  it("matches UTF-8 emoji/tag embedded inside auxpow bytes (whole scriptSig UTF-8)", () => {
    // AuxPoW magic fabe6d6d + 32-byte root containing UTF-8 🐟 bytes (f0 9f 90 9f) + 8-byte size/nonce
    const fishBytes = Buffer.from("🐟", "utf8");
    const auxRoot = Buffer.concat([fishBytes, Buffer.alloc(32 - fishBytes.length, 0xaa)]);
    const auxpow = Buffer.concat([Buffer.from("fabe6d6d", "hex"), auxRoot, Buffer.alloc(8, 0x01)]);
    const cb = makeCoinbase(auxpow);
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Fish");
  });

  it("matches tags preceded by random bytes that tokenizeScript misreads as push headers", () => {
    // Random byte 0x04 followed by 4 bytes, then 0x2f ('/' = push 47!) right at the start of "/slush-synth/"
    const tagBuf = Buffer.concat([Buffer.from([0x04, 0xde, 0xad, 0xbe, 0xef]), Buffer.from("/slush-synth/", "ascii")]);
    const cb = makeCoinbase(tagBuf);
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBe("Pool Slash");
  });

  it("matches mixed ASCII + non-ASCII CJK tags cleanly", () => {
    const cb = makeCoinbase(Buffer.from("/测试池 testpool.example/", "utf8"));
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

  it("zeroes extranonce bytes before UTF-8 matching so extranonce never matches pool tags", () => {
    // Put ASCII "/Alpha/" ONLY inside extranonce1; scriptSig payload has only "/OtherTag/"
    const alphaHex = Buffer.from("/Alpha/", "ascii").toString("hex");
    const cb = makeCoinbase(Buffer.from("/OtherTag/", "ascii"), alphaHex, 4);
    const res = identifyCoinbaseTag(cb.cb1, cb.en1, cb.en2, cb.cb2, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBeNull();
    expect(res.rawTag).toContain("/OtherTag/");
    expect(res.rawTag).not.toContain("/Alpha/");
  });

  it("applies COINBASE_REDACT before tag matching so redacted account strings never match or leak", () => {
    vi.stubEnv("COINBASE_REDACT", "FeedSecret=/Alpha/,FeedSecret=secretacct");
    vi.stubEnv("EXTRANONCE1_MASK_KEY", "test-redact-key");
    resetConnectionMaskForTests();

    const cb = makeCoinbase(Buffer.from("mined by secretacct /Alpha/", "ascii"));
    const redacted = redactCoinbasePartsForIdentity(
      "FeedSecret",
      Buffer.from(cb.cb1, "hex"),
      Buffer.from(cb.cb2, "hex"),
      Buffer.from(cb.en1, "hex"),
    );
    const res = identifyCoinbaseTag(redacted.cb1Hex, redacted.en1Hex, cb.en2, redacted.cb2Hex, matcher);
    expect(res.ok).toBe(true);
    expect(res.identity).toBeNull();
    expect(res.rawTag).not.toContain("secretacct");
    expect(res.rawTag).not.toContain("/Alpha/");
    expect(res.rawTag).toContain("*******");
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
        entries: [{ from_ms: T0 + 1000, to_ms: T0 + 3500_000, count: 10, identity: "Pool Alpha", raw_tag: null }],
      },
      {
        source_id: 1, feed: "Feed Alpha", site: "site-a", replica: "a", hour_ms: T0 + HOUR_MS,
        entries: [{ from_ms: T0 + HOUR_MS + 1000, to_ms: T0 + 2 * HOUR_MS - 1000, count: 12, identity: "Pool Alpha", raw_tag: null }],
      },
      // Hours 2 and 3 empty (gap!) -> Hour 4 resumes Pool Alpha as a distinct segment
      {
        source_id: 1, feed: "Feed Alpha", site: "site-a", replica: "a", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 1000, to_ms: T0 + 5 * HOUR_MS - 1000, count: 8, identity: "Pool Alpha", raw_tag: null }],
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
    expect(feed.split).toBe(false);
    expect(feed.connections).toHaveLength(1);
    expect(feed.connections[0].segments).toHaveLength(2);
    expect(feed.connections[0].segments[0].count).toBe(22);
    expect(feed.connections[0].segments[1].count).toBe(8);
    expect(res.bucket_switches.every((n) => n === 0)).toBe(true);
  });

  it("counts a single shared mid-bucket A->B switch across connections as switches=1 and split=false", () => {
    // 12 hours split into 2 buckets of 6 hours each: bucket 0 = [h0..h5], bucket 1 = [h6..h11].
    // Both connections switch Pool Alpha -> Pool Beta together at hour 3 (mid-bucket 0), staying Pool Beta through bucket 1.
    const samples: HourConnectionSample[] = [];
    for (const [source_id, replica] of [[1, "a"], [2, "b"]] as const) {
      for (let h = 0; h < 12; h++) {
        samples.push({
          source_id,
          feed: "Feed Synced",
          site: "site-a",
          replica,
          hour_ms: T0 + h * HOUR_MS,
          entries: [
            {
              from_ms: T0 + h * HOUR_MS + 1000,
              to_ms: T0 + (h + 1) * HOUR_MS - 1000,
              count: 10,
              identity: h < 3 ? "Pool Alpha" : "Pool Beta",
              raw_tag: null,
            },
          ],
        });
      }
    }

    const res = assembleCoinbaseIdentity(samples, T0, T_END, 2, {
      earliestMs: T0,
      tipHeight: 900_000,
      complete: true,
      hoursLoaded: 12,
      hoursTotal: 12,
    });

    expect(res.feeds).toHaveLength(1);
    const feed = res.feeds[0];
    expect(feed.switches).toBe(1);
    expect(feed.split).toBe(false);
    expect(feed.changed).toBe(true);
    expect(res.bucket_switches).toEqual([1, 0]);
  });

  it("detects a connection-handover switch when old connection stops and replacement starts with a new identity", () => {
    const samples: HourConnectionSample[] = [
      // site-a/a runs Pool Alpha hours 0..2 then stops
      {
        source_id: 1, feed: "Feed Handover", site: "site-a", replica: "a", hour_ms: T0,
        entries: [{ from_ms: T0 + 1000, to_ms: T0 + 3 * HOUR_MS - 1000, count: 15, identity: "Pool Alpha", raw_tag: null }],
      },
      // site-b/a starts at hour 4 with Pool Beta
      {
        source_id: 2, feed: "Feed Handover", site: "site-b", replica: "a", hour_ms: T0 + 4 * HOUR_MS,
        entries: [{ from_ms: T0 + 4 * HOUR_MS + 1000, to_ms: T0 + 8 * HOUR_MS - 1000, count: 20, identity: "Pool Beta", raw_tag: null }],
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
    expect(feed.switches).toBe(1);
    expect(feed.split).toBe(false);
    expect(feed.changed).toBe(true);
    expect(res.bucket_switches[4]).toBe(1);
    expect(res.bucket_switches.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("counts simultaneous cross-feed switches in bucket_switches and marks split only on genuine concurrent disagreement", () => {
    const samples: HourConnectionSample[] = [
      // Feed One switches Pool Alpha -> Pool Beta at hour 4 on replica a, while replica b stays Pool Alpha (true overlap split!)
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
