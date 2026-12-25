import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { DEFAULT_PAGES } from "../fixture";
import { shardPages } from "../interleave";
import { mergeResults, parseMergeArgs, runMerge } from "../merge";
import { countWorse, markdown, type PageMetrics, type Results } from "../report";

function metricsFor(seed: number, over: Partial<PageMetrics> = {}): PageMetrics {
  return {
    loadScriptS: 0.5 + seed * 0.1,
    loadLongestTaskMs: 80 + seed * 10,
    loadLongTasksMs: 120 + seed * 15,
    streamCpuPct: 12 + seed,
    streamLongTasks: seed % 3,
    streamLongestTaskMs: 60 + seed * 5,
    fps: 60 - (seed % 5),
    heapMB: 10 + seed * 0.5,
    heapGrowthMB: 0.2,
    domNodes: 500 + seed * 50,
    readyMs: 1800 + seed * 100,
    ...over,
  };
}

function makeFullResults(
  pagesList: readonly string[],
  label: string,
  overByPage: Record<string, Partial<PageMetrics>> = {},
  optOverrides: Record<string, unknown> = {},
): Results {
  const pages: Record<string, PageMetrics> = {};
  pagesList.forEach((p, i) => {
    pages[p] = metricsFor(i + 1, overByPage[p]);
  });
  return {
    label,
    options: {
      baseUrl: "http://127.0.0.1:3100",
      pages: [...pagesList],
      runs: 3,
      settleSeconds: 5,
      readyTimeoutSeconds: 30,
      streamSeconds: 30,
      rate: 10,
      cpu: 4,
      connectionsAll: false,
      interleaved: true,
      ...optOverrides,
    },
    pages,
  };
}

function makeShards(
  full: Results,
  total: number,
  perShardOptOverrides: Record<number, Record<string, unknown>> = {},
): Results[] {
  const allPages = Object.keys(full.pages);
  return Array.from({ length: total }, (_, idx) => {
    const index = idx + 1;
    const slice = shardPages(allPages, { index, total });
    const pages: Record<string, PageMetrics> = {};
    for (const p of slice) pages[p] = full.pages[p];
    return {
      label: full.label,
      options: {
        ...full.options,
        pages: slice,
        shard: { index, total },
        allPages,
        ...(perShardOptOverrides[index] ?? {}),
      },
      pages,
    };
  });
}

describe("mergeResults", () => {
  it("merges scrambled shards back into exact canonical DEFAULT_PAGES order and matches unsharded markdown byte-for-byte", () => {
    const baseFull = makeFullResults(DEFAULT_PAGES, "base (1234567)", {}, { baseUrl: "http://127.0.0.1:3102" });
    const prFull = makeFullResults(DEFAULT_PAGES, "this PR", {
      "/": { loadLongestTaskMs: 900 }, // worse
      "/sankey": { streamCpuPct: 4 }, // better
    });

    const prShards = makeShards(prFull, 4);
    const baseShards = makeShards(baseFull, 4);

    // Deliberately scramble shard order
    const mergedPr = mergeResults([prShards[2], prShards[0], prShards[3], prShards[1]]);
    const mergedBase = mergeResults([baseShards[3], baseShards[1], baseShards[0], baseShards[2]]);

    expect(Object.keys(mergedPr.pages)).toEqual([...DEFAULT_PAGES]);
    expect(Object.keys(mergedBase.pages)).toEqual([...DEFAULT_PAGES]);
    expect(mergedPr).toEqual(prFull);
    expect(mergedBase).toEqual(baseFull);
    expect(mergedPr.options.shard).toBeUndefined();
    expect(mergedPr.options.allPages).toBeUndefined();

    const unshardedMd = markdown(prFull, baseFull);
    const shardedMd = markdown(mergedPr, mergedBase);
    expect(shardedMd).toBe(unshardedMd);
    expect(countWorse(mergedPr, mergedBase)).toBe(1);
    expect(shardedMd).toContain("⚠️ 1 metric(s) worse than base (1234567) beyond noise.");
  });

  it("handles n > pages (empty shards) and odd page counts cleanly", () => {
    const few = makeFullResults(["/", "/timing"], "this PR");
    const fewShards = makeShards(few, 4);
    expect(Object.keys(fewShards[2].pages)).toEqual([]);
    expect(Object.keys(fewShards[3].pages)).toEqual([]);
    expect(mergeResults([fewShards[3], fewShards[1], fewShards[2], fewShards[0]])).toEqual(few);

    const odd = makeFullResults(["/", "/timing", "/sankey", "/forks", "/v"], "this PR");
    const oddShards = makeShards(odd, 4);
    expect(mergeResults([oddShards[1], oddShards[3], oddShards[0], oddShards[2]])).toEqual(odd);
  });

  it("propagates readyFallback if any shard fell back and omits it when none did", () => {
    const baseFull = makeFullResults(DEFAULT_PAGES, "base (abcdef0)");
    const shards = makeShards(baseFull, 4, { 3: { readyFallback: true } });
    const merged = mergeResults(shards);
    expect(merged.options.readyFallback).toBe(true);

    const cleanMerged = mergeResults(makeShards(baseFull, 4));
    expect("readyFallback" in cleanMerged.options).toBe(false);
  });

  it("rejects missing shards, duplicate shards, mismatched totals, mismatched options, and duplicate/missing pages", () => {
    const full = makeFullResults(DEFAULT_PAGES, "this PR");
    const shards = makeShards(full, 4);

    expect(() => mergeResults([])).toThrow(/no shard results/);
    expect(() => mergeResults([shards[0], shards[2], shards[3]])).toThrow(/missing shard\(s\) 2 of 4/);
    expect(() => mergeResults([shards[0], shards[0], shards[2], shards[3]])).toThrow(/duplicate shard index 1/);

    const badTotal = { ...shards[1], options: { ...shards[1].options, shard: { index: 2, total: 5 } } };
    expect(() => mergeResults([shards[0], badTotal, shards[2], shards[3]])).toThrow(/shard total mismatch/);

    const badRuns = { ...shards[1], options: { ...shards[1].options, runs: 5 } };
    expect(() => mergeResults([shards[0], badRuns, shards[2], shards[3]])).toThrow(/option runs mismatch/);

    const badLabel = { ...shards[1], label: "other" };
    expect(() => mergeResults([shards[0], badLabel, shards[2], shards[3]])).toThrow(/label mismatch/);

    const dupPage = {
      ...shards[1],
      pages: { ...shards[1].pages, "/": shards[0].pages["/"] },
    };
    expect(() => mergeResults([shards[0], dupPage, shards[2], shards[3]])).toThrow(/duplicate page "\/"/);

    const droppedPage = { ...shards[0], pages: { "/forks": shards[0].pages["/forks"] } };
    expect(() => mergeResults([droppedPage, shards[1], shards[2], shards[3]])).toThrow(/missing page\(s\) from shards: \//);
  });
});

describe("parseMergeArgs", () => {
  it("parses multi-file --pr/--base flags, repeated flags, and --fail-on-regression", () => {
    const o = parseMergeArgs([
      "--pr", "pr-1.json", "pr-2.json",
      "--base", "base-1.json", "base-2.json",
      "--out", "out-pr.json",
      "--compare-out", "out-base.json",
      "--markdown", "perf.md",
      "--fail-on-regression",
    ]);
    expect(o).toEqual({
      prFiles: ["pr-1.json", "pr-2.json"],
      baseFiles: ["base-1.json", "base-2.json"],
      out: "out-pr.json",
      compareOut: "out-base.json",
      markdown: "perf.md",
      failOnRegression: true,
    });
  });

  it("rejects missing required arguments and unknown flags", () => {
    expect(() => parseMergeArgs([])).toThrow(/--pr requires/);
    expect(() => parseMergeArgs(["--pr", "a.json", "--compare-out", "b.json"])).toThrow(/--compare-out requires --base/);
    expect(() => parseMergeArgs(["--pr", "a.json", "--bogus"])).toThrow(/unknown argument/);
  });
});

describe("runMerge", () => {
  it("writes merged JSONs + identical markdown report and preserves regression exit behavior", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-merge-test-"));
    try {
      const baseFull = makeFullResults(DEFAULT_PAGES, "base (1111111)", {}, { baseUrl: "http://127.0.0.1:3102" });
      const cleanPrFull = makeFullResults(DEFAULT_PAGES, "this PR");
      const regressedPrFull = makeFullResults(DEFAULT_PAGES, "this PR", {
        "/timing": { streamCpuPct: 80 },
      });

      const writeShards = (prefix: string, shards: Results[]) =>
        shards.map((s, i) => {
          const p = join(dir, `${prefix}-shard-${i + 1}.json`);
          writeFileSync(p, JSON.stringify(s, null, 2));
          return p;
        });

      const basePaths = writeShards("base", makeShards(baseFull, 4));
      const cleanPrPaths = writeShards("clean-pr", makeShards(cleanPrFull, 4));
      const regressedPrPaths = writeShards("regressed-pr", makeShards(regressedPrFull, 4));

      // 1. Clean run with --fail-on-regression -> exit 0, exact unsharded markdown
      const cleanOut = runMerge({
        prFiles: cleanPrPaths,
        baseFiles: basePaths,
        out: join(dir, "clean-pr.json"),
        compareOut: join(dir, "clean-base.json"),
        markdown: join(dir, "clean.md"),
        failOnRegression: true,
      });
      expect(cleanOut.worse).toBe(0);
      expect(cleanOut.exitCode).toBe(0);
      expect(cleanOut.markdown).toBe(markdown(cleanPrFull, baseFull));
      expect(readFileSync(join(dir, "clean.md"), "utf8")).toBe(cleanOut.markdown + "\n");
      expect(JSON.parse(readFileSync(join(dir, "clean-pr.json"), "utf8"))).toEqual(cleanPrFull);
      expect(JSON.parse(readFileSync(join(dir, "clean-base.json"), "utf8"))).toEqual(baseFull);

      // 2. Regressed run with default mode (matches run.ts advisory behavior) -> reports ⚠️, exits 0
      const advisoryOut = runMerge({
        prFiles: regressedPrPaths,
        baseFiles: basePaths,
        out: join(dir, "reg-pr.json"),
        compareOut: join(dir, "reg-base.json"),
        markdown: join(dir, "reg.md"),
        failOnRegression: false,
      });
      expect(advisoryOut.worse).toBe(1);
      expect(advisoryOut.exitCode).toBe(0);
      expect(advisoryOut.markdown).toBe(markdown(regressedPrFull, baseFull));
      expect(advisoryOut.markdown).toContain("⚠️ 1 metric(s) worse than base (1111111) beyond noise.");

      // 3. Regressed run with --fail-on-regression -> reports ⚠️, exits 1
      const strictOut = runMerge({
        prFiles: regressedPrPaths,
        baseFiles: basePaths,
        out: join(dir, "strict-pr.json"),
        compareOut: join(dir, "strict-base.json"),
        markdown: join(dir, "strict.md"),
        failOnRegression: true,
      });
      expect(strictOut.worse).toBe(1);
      expect(strictOut.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when PR and base shards cover different page sets", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-merge-mismatch-"));
    try {
      const pr = makeFullResults(["/", "/timing"], "this PR");
      const base = makeFullResults(["/", "/forks"], "base (1111111)");
      const prPath = join(dir, "pr-1.json");
      const basePath = join(dir, "base-1.json");
      writeFileSync(prPath, JSON.stringify(pr));
      writeFileSync(basePath, JSON.stringify(base));
      expect(() =>
        runMerge({
          prFiles: [prPath],
          baseFiles: [basePath],
          out: join(dir, "out.json"),
          failOnRegression: false,
        }),
      ).toThrow(/page mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
