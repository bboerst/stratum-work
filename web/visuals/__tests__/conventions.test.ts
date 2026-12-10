import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { visuals } from "../registry";

// Conventions that used to be prose in visuals/AGENTS.md, checked instead of described. The data-access, D3, time-axis,
// svg and meta.ts import rules are lint rules (eslint.config.mjs).
const root = join(__dirname, "..");
const folders = readdirSync(root).filter((d) => statSync(join(root, d)).isDirectory() && !["framework", "__tests__"].includes(d));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "node_modules" ? [] : sources(p);
    return /\.(ts|tsx)$/.test(f) && f !== "conventions.test.ts" ? [p] : [];
  });
}

// Well-known public pool names. A visual never singles out a named pool (pool names come only from the data, as
// labels), and test data is synthetic (this repository is public).
const POOL_NAMES = /\b(Foundry|AntPool|ViaBTC|F2Pool|SpiderPool|MARA ?Pool|Luxor|Braiins|SECPOOL|Binance ?Pool|OCEAN|SBI ?Crypto|Poolin|BTC\.com|KuCoin ?Pool|Ultimus|Carbon ?Negative|WhitePool|Mining ?Squared|Titan|EMCD|Kano|Solo ?CK|NiceHash|DEMAND)\b/;

describe("visual folders", () => {
  it.each(folders)("%s is a registered visual with meta.ts, index.ts and a test", (id) => {
    expect(existsSync(join(root, id, "meta.ts")), "meta.ts").toBe(true);
    expect(existsSync(join(root, id, "index.ts")), "index.ts").toBe(true);
    expect(visuals.map((v) => v.id), "registered in registry.ts (npm run new-visual does it)").toContain(id);
    const own = join(root, id, "__tests__");
    const ownTests = existsSync(own) && readdirSync(own).some((f) => f.endsWith(".test.ts"));
    const shared = readdirSync(join(root, "__tests__")).some((f) => readFileSync(join(root, "__tests__", f), "utf8").includes(`../${id}/`));
    expect(ownTests || shared, `a test in visuals/${id}/__tests__/ (the scaffold writes one)`).toBe(true);
  });

  it.each(visuals.map((v) => [v.id, v] as const))("%s: description is one short sentence", (_, v) => {
    expect(v.description.length).toBeLessThanOrEqual(160);
    expect(v.description.replace(/\b(e\.g|i\.e|vs)\./g, "").split(/[.!?](\s|$)/).filter((s) => s && s.trim()).length).toBeLessThanOrEqual(1);
  });

  it.each(visuals.map((v) => [v.id] as const))("%s is linked from docs/methodology.md (how it's measured)", (id) => {
    const methodology = readFileSync(join(root, "..", "..", "docs", "methodology.md"), "utf8");
    expect(methodology.includes(`/v/${id}`), `add a [/v/${id}] link to its section in docs/methodology.md`).toBe(true);
  });

  it("no visual source or test names a real pool", () => {
    const hits = sources(root)
      .filter((p) => !p.includes(`${join(root, "framework")}`))
      .flatMap((p) => readFileSync(p, "utf8").split("\n").map((l, i) => [p, i + 1, l] as const))
      .filter(([, , l]) => /["'`]/.test(l) && POOL_NAMES.test(l))
      .map(([p, n, l]) => `${p.slice(root.length + 1)}:${n}: ${l.trim()}`);
    expect(hits, "use synthetic pool names; colours from poolColor()").toEqual([]);
  });
});
