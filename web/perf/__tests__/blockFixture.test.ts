import { describe, it, expect } from "vitest";
import { BASE_HEIGHT, DEFAULT_FIXTURE, Fixture } from "../fixture";
import { bandSteps, blockSetKey, blockTimeline, findingLines, hasFork, rawRow, rawTemplates } from "../../lib/blockPage";
import { blockCoinbase, extranonceLayout } from "../../lib/blockCoinbase";
import { blockForkView } from "../../lib/blockFork";
import { feedWeights } from "../../lib/homeForks";
import type { HeightDigest } from "../../lib/heightDigest";
import type { BlockMatches } from "../../lib/blockTemplateMatches";
import type { ForkLanes } from "../../lib/forkLanes";
import type { SortedRow } from "../../types/tableTypes";

// The harness answers the Block page's APIs from the fixture: each route must read as the redesigned Block page reads it.
describe("the Block page perf fixture", () => {
  const now = 1_800_000_000;
  const fx = new Fixture(DEFAULT_FIXTURE, now);
  const H = BASE_HEIGHT;

  it("produces a complete height digest that drives the timeline, band, findings and fork card", () => {
    const digest = fx.heightDigest(now, H) as unknown as HeightDigest;
    const tl = blockTimeline(digest, digest.first_template_ms);
    expect(tl.rows).toHaveLength(DEFAULT_FIXTURE.pools - 2);
    expect(tl.midHeight).toHaveLength(1);
    expect(tl.untimed).toHaveLength(1);
    expect(tl.blockMs).toBeGreaterThan(0);
    expect(tl.rows.some((r) => r.matchMs !== null)).toBe(true);

    const w = feedWeights(tl.rows.map((r) => r.feed), (f) => f, () => 3);
    expect(bandSteps(tl.rows, w, tl.blockMs!).length).toBeGreaterThan(2);
    expect(hasFork(digest)).toBe(true);
    expect(findingLines(digest).length).toBeGreaterThanOrEqual(2);
  });

  it("matches the block's coinbase and transaction set against the height's mining-notify templates", () => {
    const rows = fx.miningNotify(now, H) as unknown as SortedRow[];
    expect(rows).toHaveLength(DEFAULT_FIXTURE.pools * DEFAULT_FIXTURE.templatesPerHeight);
    expect(rawTemplates(rows, "all", null)).toHaveLength(rows.length);
    const sample = rawRow(rows.find((r) => r.merkle_branches.length > 0)!);
    expect(sample.outputBtc).not.toBeNull();
    expect(sample.tag).toContain("Synthetic Pool");

    const matches = fx.blockTemplateMatches(now, H).blocks as unknown as BlockMatches[];
    expect(matches).toHaveLength(1);
    expect(matches[0].state).toBe("verified");
    const setKey = blockSetKey(rows, matches[0].matches.map((m) => ({ feed: m.pool, us: Number(m.first_us) })));
    expect(setKey).not.toBeNull();

    const [cbRow] = fx.blockCoinbase(now, H).blocks;
    const layout = extranonceLayout(cbRow.coinbase!, rows, [matches[0].matches[0].pool]);
    expect(layout?.exact).toBe(true);
    const cb = blockCoinbase(cbRow.coinbase!, H, layout, cbRow.txid);
    expect(cb.ok).toBe(true);
    expect(cb.txidMatches).toBe(true);
    expect(cb.height).toBe(H);
    expect(cb.feesSats).toBeGreaterThan(0);
  });

  it("produces 4-tuple fork lanes and centered blocks for the Block page", () => {
    const digest = fx.heightDigest(now, H) as unknown as HeightDigest;
    const lanes = fx.forkLanes(now, H) as unknown as ForkLanes;
    const tl = blockTimeline(digest, digest.first_template_ms);
    const view = blockForkView(lanes, digest.first_template_ms, tl.endMs);
    expect(view.rows).toHaveLength(DEFAULT_FIXTURE.pools);
    expect(view.colours).toContain("active");
    expect(view.colours).toContain("stale");
    expect(view.anyEmpty).toBe(true);
    expect(view.marks.some((m) => m.next)).toBe(true);

    const blocks = fx.blocks(now, 40, H).blocks;
    expect(blocks.some((b) => b.height === H)).toBe(true);
  });
});
