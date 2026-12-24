import { describe, it, expect } from "vitest";
import { DEFAULT_FIXTURE, Fixture } from "../fixture";
import { coalition } from "../../lib/cooperate";
import { chartLegend, columnSegments, epochColumns, epochDetail, lastFullEpoch, poolColours } from "../../lib/providersPage";
import type { TemplateProviders } from "../../lib/templateProviders";

// The harness answers /api/template-providers from the fixture: it must read as the page reads the real route.
describe("the template providers fixture", () => {
  const now = 1_800_000_000;
  const answer = (range: string) => new Fixture(DEFAULT_FIXTURE, now).templateProviders(now, range) as unknown as TemplateProviders;

  it("gives the page its epoch columns per range, the current epoch last and so far", () => {
    expect(answer("6e").columns).toHaveLength(6);
    expect(answer("26e").columns).toHaveLength(26);
    expect(epochColumns(answer("6e"))).toHaveLength(6);
    expect(epochColumns(answer("26e"))).toHaveLength(26);
    const rawAll = answer("all");
    expect(rawAll.columns.some((c) => c.label === "now")).toBe(false);
    expect(rawAll.pies.find((p) => p.label === "2,016 blocks")?.tot).toBe(2016);
    const all = epochColumns(rawAll);
    expect(all).toHaveLength(66);
    expect(all.slice(0, -1).every((c) => c.complete && c.blocks === 2016)).toBe(true);
    expect(all[65].complete).toBe(false);
    expect(lastFullEpoch(all)).toBe(all[64]);
  });

  it("counts every block of a column once, with providers serving several feeds", () => {
    const data = answer("26e");
    const col = lastFullEpoch(epochColumns(data))!;
    const d = epochDetail(col);
    expect(d.rows.reduce((s, r) => s + r.blocks, 0)).toBe(2016);
    expect(d.providers).toBe(14);
    expect(d.shared).toBeGreaterThan(3);
    expect(chartLegend([col], data.legend).map((l) => l.kind)).toEqual([...Array(8).fill("provider"), "others", "miner", "unplaced"]);
  });

  it("has early epochs where a pool with a colour wasn't collected, drawn outlined, every block counted once", () => {
    const data = answer("all");
    const colours = poolColours(data.legend);
    const [first] = epochColumns(data);
    const segs = columnSegments(first, colours);
    expect(segs.filter((s) => s.kind === "uncollected")).toHaveLength(1);
    expect(segs.reduce((s, x) => s + x.n, 0)).toBe(2016);
    const d = epochDetail(first, colours);
    expect(d.rows.filter((r) => r.kind === "uncollected")).toHaveLength(1);
    expect(d.rows.reduce((s, r) => s + r.blocks, 0)).toBe(2016);
    expect(chartLegend(epochColumns(data), data.legend).map((l) => l.kind)).toContain("uncollected");
  });

  it("carries consistent coalition coverage and error bands on every epoch column", () => {
    const data = answer("6e");
    for (const raw of data.columns) {
      const c = coalition(raw);
      expect(c.proven).not.toBeNull();
      expect(c.k50.k).not.toBeNull();
      expect(c.k33.k).not.toBeNull();
      expect(c.k50.provenLo!).toBeLessThanOrEqual(c.k50.lo!);
      expect(c.k50.lo!).toBeLessThanOrEqual(c.k50.k!);
      expect(c.k50.k!).toBeLessThanOrEqual(c.k50.hi!);
      expect(c.k50.hi!).toBeLessThanOrEqual(c.k50.provenHi!);
      expect(c.proven! + c.tiebreak! + c.byName! + c.minerBuilt + c.notCollected + c.several + c.unidentified).toBe(c.tot);
    }
  });
});
