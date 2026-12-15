import { describe, expect, it } from "vitest";
import { deriveFeeRevenue, MIN_PROVIDERS, subsidy, type FeeRevenueInputs, type ValueRow } from "../feeRevenue";
import type { NodeRow, PairRow } from "../templateProviders";

// synthetic pools and feeds only (public repository)
const H = 2016 * 500 + 10;               // epoch 500
const SUB = subsidy(H);
const pools = new Map([[1, "Pool A"], [2, "Pool B"], [3, "Pool C"], [4, "Pool D"], [5, "Pool E"], [6, "Pool F"]]);

/** Six providers: feeds a..f each paying its own pool, plus a2 sharing every set with a (one provider, Pool A). */
function inputs(values: ValueRow[], blocks = [{ height: H, seen_ms: 100_000 }]): FeeRevenueInputs {
  const feeds = ["a", "b", "c", "d", "e", "f"];
  const nodes: NodeRow[] = feeds.map((f, i) => ({ epoch: 500, feed: f, pool_id: i + 1, sets: 50, templates: 60 }));
  nodes.push({ epoch: 500, feed: "a2", pool_id: 1, sets: 50, templates: 50 });
  const pairs: PairRow[] = [{ epoch: 500, feed_a: "a", pool_a: 1, feed_b: "a2", pool_b: 1, shared: 50 }];
  return { from_height: H, to_height: H, blocks, values, nodes, pairs, counted: [{ epoch: 500, heights: 100 }], poolNames: pools };
}
const v = (feed: string, pool_id: number, fees: number, received_ms = 90_000, height = H): ValueRow =>
  ({ height, feed, pool_id, value: SUB + fees, received_ms });

describe("deriveFeeRevenue", () => {
  it("compares each provider's value with the median provider's, as sats and as a share of fees", () => {
    const r = deriveFeeRevenue(inputs([v("a", 1, 1_000_000), v("b", 2, 1_100_000), v("c", 3, 1_200_000),
      v("d", 4, 1_300_000), v("e", 5, 1_400_000)]));
    expect(r.heights_compared).toBe(1);
    expect(r.median_fees_sats).toBe(1_200_000);
    const byName = Object.fromEntries(r.providers.map(p => [p.name, p]));
    expect(byName["a +1"].points).toEqual([{ height: H, delta_sats: -200_000, delta_pct: -200_000 / 1_200_000 * 100, age_ms: 10_000 }]);
    expect(byName["c"].median_sats).toBe(0);
    // highest median first
    expect(r.providers.map(p => p.name)).toEqual(["e", "d", "c", "b", "a +1"]);
  });

  it("a provider behind two feeds counts once, with its latest template", () => {
    const r = deriveFeeRevenue(inputs([v("a", 1, 900_000, 80_000), v("a2", 1, 1_500_000, 95_000), v("b", 2, 1_000_000),
      v("c", 3, 1_000_000), v("d", 4, 1_000_000), v("e", 5, 1_000_000)]));
    const a = r.providers.find(p => p.name === "a +1")!;
    expect(a.feeds).toEqual(["a", "a2"]);
    expect(a.pools).toEqual(["Pool A"]);
    expect(a.points![0]).toMatchObject({ delta_sats: 500_000, age_ms: 5_000 });
    expect(r.providers).toHaveLength(5);
  });

  it(`skips a block with fewer than ${MIN_PROVIDERS} providers, and one without an arrival time`, () => {
    const four = [v("a", 1, 1), v("b", 2, 1), v("c", 3, 1), v("d", 4, 1)];
    expect(deriveFeeRevenue(inputs(four)).heights_compared).toBe(0);
    const r = deriveFeeRevenue(inputs([...four, v("e", 5, 1)], []));
    expect(r.heights_compared).toBe(0);
    expect(r.heights_skipped).toBe(1);
  });

  it("counts a node that is no feed's provider as ungrouped", () => {
    const i = inputs([v("a", 1, 1), v("b", 2, 1), v("c", 3, 1), v("d", 4, 1), v("e", 5, 1), v("tiny", 6, 9)]);
    i.nodes.push({ epoch: 500, feed: "tiny", pool_id: 6, sets: 2, templates: 2 });   // under SETS_MIN: no provider
    const r = deriveFeeRevenue(i);
    expect(r.ungrouped).toBe(1);
    expect(r.providers.map(p => p.name)).not.toContain("tiny");
  });

  it("one provider keeps one row across epochs, whichever of its feeds has the most sets", () => {
    const i = inputs([v("a", 1, 1), v("b", 2, 1), v("c", 3, 1), v("d", 4, 1), v("e", 5, 1),
      v("a", 1, 1, 90_000, H + 2016), v("b", 2, 1, 90_000, H + 2016), v("c", 3, 1, 90_000, H + 2016),
      v("d", 4, 1, 90_000, H + 2016), v("e", 5, 1, 90_000, H + 2016)],
      [{ height: H, seen_ms: 100_000 }, { height: H + 2016, seen_ms: 100_000 }]);
    // epoch 501: the same feeds, a2 now with more sets than a
    i.nodes.push(...i.nodes.filter(n => n.epoch === 500).map(n => ({ ...n, epoch: 501, sets: n.feed === "a2" ? 90 : n.sets })));
    i.pairs.push({ ...i.pairs[0], epoch: 501 });
    i.counted.push({ epoch: 501, heights: 100 });
    const r = deriveFeeRevenue({ ...i, to_height: H + 2016 }, true);
    expect(r.providers.map(p => p.name).sort()).toEqual(["a +1", "b", "c", "d", "e"]);
    expect(r.providers.find(p => p.name === "a +1")!.n).toBe(2);
  });

  it("leaves out points for long windows", () => {
    const i = inputs([v("a", 1, 1), v("b", 2, 1), v("c", 3, 1), v("d", 4, 1), v("e", 5, 1)]);
    expect(deriveFeeRevenue({ ...i, from_height: H - 2015 }).providers[0].points).toBeUndefined();
  });

  it("subsidy halves every 210,000 blocks", () => {
    expect(subsidy(0)).toBe(5_000_000_000);
    expect(subsidy(840_000)).toBe(312_500_000);
    expect(subsidy(1_050_000)).toBe(156_250_000);
  });
});
