import { describe, it, expect } from "vitest";
import { defaults, parseValue, queryKey, resolve, toQuery } from "../framework/settings";
import type { SettingsSchema } from "../framework/types";
import { visuals, findVisual, visualLoaders } from "../registry";
import { catalog, entryForPath, groupByCategory, searchCatalog } from "../catalog";
import { CATEGORIES } from "../framework/categories";

const schema = {
  mode: { type: "enum", label: "Mode", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
  n: { type: "number", label: "N", default: 3, min: 1, max: 5 },
  on: { type: "boolean", label: "On", default: true },
} as const satisfies SettingsSchema;

describe("settings", () => {
  it("resolves defaults, then layers, keeping only valid values", () => {
    expect(defaults(schema)).toEqual({ mode: "a", n: 3, on: true });
    expect(resolve(schema, { mode: "b" }, { n: "4", on: "0" })).toEqual({ mode: "b", n: 4, on: false });
    // invalid values from a shared URL or old storage are ignored, numbers are clamped
    expect(resolve(schema, { mode: "evil", n: "1e9", on: "maybe" })).toEqual({ mode: "a", n: 5, on: true });
    expect(resolve(schema, { n: "abc" }, { n: "" })).toEqual({ mode: "a", n: 3, on: true });
  });

  it("parses each type strictly", () => {
    expect(parseValue(schema.on, "1")).toBe(true);
    expect(parseValue(schema.on, "yes")).toBeUndefined();
    expect(parseValue(schema.n, -7)).toBe(1);
    expect(parseValue(schema.mode, { toString: () => "b" })).toBe("b");
    expect(parseValue(schema.mode, null)).toBeUndefined();
  });

  it("puts only non-default values in the URL, round-tripping through resolve", () => {
    const values = { mode: "b" as const, n: 3, on: false };
    const q = toQuery(schema, values);
    expect(q).toEqual({ mode: "b", on: "0" });
    expect(resolve(schema, q)).toEqual(values);
  });

  it("prefixes query keys per instance so visuals can share a page", () => {
    expect(queryKey(null, "n")).toBe("n");
    expect(queryKey("v2", "n")).toBe("v2.n");
  });
});

describe("registry", () => {
  it("has unique, URL-safe ids, a loader per visual and valid setting defaults", async () => {
    const ids = visuals.map((v) => v.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(visualLoaders).sort()).toEqual([...ids].sort());
    for (const v of visuals) {
      expect(v.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(v.title.length).toBeGreaterThan(0);
      const { default: def } = await visualLoaders[v.id]();
      // the loaded definition is the same visual as its meta: id, title, icon, status, category
      expect({ ...def, settings: undefined, component: undefined, about: undefined }).toMatchObject(v);
      // every default must survive its own validation
      expect(resolve(def.settings, defaults(def.settings))).toEqual(defaults(def.settings));
    }
    expect(findVisual("pool-clocks")?.title).toBe("Pool clocks");
    expect(findVisual("nope")).toBeUndefined();
  });
});

describe("catalog", () => {
  it("has unique ids and hrefs, each in a known category", () => {
    expect(new Set(catalog.map((e) => e.id)).size).toBe(catalog.length);
    expect(new Set(catalog.map((e) => e.href)).size).toBe(catalog.length);
    const cats: string[] = CATEGORIES.map((c) => c.id);
    for (const e of catalog) expect(cats).toContain(e.category);
  });

  it("finds the entry for a path and its sub-paths, without matching everything under /", () => {
    expect(entryForPath("/")).toBeUndefined();
    expect(entryForPath("/table")?.id).toBe("table");
    expect(entryForPath("/forks/123")?.id).toBe("forks");
    expect(entryForPath("/v/pool-clocks")?.id).toBe("pool-clocks");
    expect(entryForPath("/infra")).toBeUndefined();
    expect(entryForPath("/v")).toBeUndefined();
  });

  it("searches title, description and category label; every word must match", () => {
    expect(searchCatalog("").length).toBe(catalog.length);
    expect(searchCatalog("  POOL clocks ").map((e) => e.id)).toEqual(["pool-clocks"]);
    expect(searchCatalog("chain").map((e) => e.id)).toContain("forks"); // category label "Chain & forks"
    expect(searchCatalog("clocks merkle")).toEqual([]);
  });

  it("groups in category order and leaves empty categories out", () => {
    const groups = groupByCategory(catalog);
    const order = CATEGORIES.map((c) => c.id);
    expect(groups.map((g) => order.indexOf(g.id))).toEqual([...groups.map((g) => order.indexOf(g.id))].sort((a, b) => a - b));
    expect(groupByCategory(searchCatalog("pool clocks")).map((g) => g.id)).toEqual(["pools"]);
  });
});
