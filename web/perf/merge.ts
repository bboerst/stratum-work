// Combines partial shard results from `run.ts --shard <i>/<n>` into one canonical Results JSON and markdown report.
//
// Each shard measures its slice of pages with PR and base alternating run-by-run on the same runner, so runner drift
// cancels out per page. Merging restores the exact canonical page order and produces the same JSON and markdown
// report as an unsharded run.

import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_PAGES } from "./fixture";
import { countWorse, markdown, type PageMetrics, type Results } from "./report";

export interface MergeOptions {
  prFiles: string[];
  baseFiles: string[];
  out: string;
  compareOut?: string;
  markdown?: string;
  /** Exit non-zero if any metric is worse than base beyond noise (default: false, matching `run.ts`). */
  failOnRegression: boolean;
}

export interface MergeRunOutput {
  pr: Results;
  base?: Results;
  markdown: string;
  worse: number;
  exitCode: number;
}

const CONSISTENT_OPTION_KEYS = [
  "runs",
  "cpu",
  "streamSeconds",
  "rate",
  "settleSeconds",
  "readyTimeoutSeconds",
  "connectionsAll",
  "interleaved",
] as const;

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * Merge partial `Results` objects from parallel shards into a single `Results` object in canonical page order.
 *
 * Validates shard completeness (`1..total` with no missing or duplicate shard indices), matching run options across
 * shards, and disjoint page coverage. Restores `pageOrder` (or `options.allPages`, else `DEFAULT_PAGES`).
 */
export function mergeResults(shards: readonly Results[], pageOrder?: readonly string[]): Results {
  if (shards.length === 0) throw new Error("no shard results to merge");

  const anyShardMeta = shards.some((s) => s.options.shard !== undefined);
  let orderedShards: Results[];

  if (anyShardMeta) {
    const seenIndices = new Set<number>();
    let expectedTotal: number | null = null;
    for (const s of shards) {
      const meta = s.options.shard;
      if (
        !meta ||
        !Number.isSafeInteger(meta.index) ||
        !Number.isSafeInteger(meta.total) ||
        meta.total < 1 ||
        meta.index < 1 ||
        meta.index > meta.total
      ) {
        throw new Error(`invalid shard metadata: ${JSON.stringify(meta)}`);
      }
      if (expectedTotal === null) expectedTotal = meta.total;
      else if (meta.total !== expectedTotal) {
        throw new Error(`shard total mismatch: expected ${expectedTotal}, got ${meta.total}`);
      }
      if (seenIndices.has(meta.index)) {
        throw new Error(`duplicate shard index ${meta.index}`);
      }
      seenIndices.add(meta.index);
    }
    const missing: number[] = [];
    for (let i = 1; i <= expectedTotal!; i++) {
      if (!seenIndices.has(i)) missing.push(i);
    }
    if (missing.length > 0) {
      throw new Error(`missing shard(s) ${missing.join(", ")} of ${expectedTotal}`);
    }
    orderedShards = [...shards].sort((a, b) => a.options.shard!.index - b.options.shard!.index);
  } else {
    orderedShards = [...shards];
  }

  const first = orderedShards[0];
  for (let i = 1; i < orderedShards.length; i++) {
    const s = orderedShards[i];
    if (s.label !== first.label) {
      throw new Error(`label mismatch across shards: ${JSON.stringify(first.label)} vs ${JSON.stringify(s.label)}`);
    }
    for (const key of CONSISTENT_OPTION_KEYS) {
      if (s.options[key] !== first.options[key]) {
        throw new Error(
          `option ${key} mismatch across shards: ${JSON.stringify(first.options[key])} vs ${JSON.stringify(s.options[key])}`,
        );
      }
    }
    if (!sameStringArray(s.options.allPages, first.options.allPages)) {
      throw new Error("allPages mismatch across shards");
    }
  }

  const pageMap = new Map<string, PageMetrics>();
  for (const s of orderedShards) {
    for (const [path, metrics] of Object.entries(s.pages)) {
      if (pageMap.has(path)) {
        throw new Error(`duplicate page ${JSON.stringify(path)} across shards`);
      }
      pageMap.set(path, metrics);
    }
  }

  const declaredAllPages = first.options.allPages;
  if (declaredAllPages) {
    const missingPages = declaredAllPages.filter((p) => !pageMap.has(p));
    if (missingPages.length > 0) {
      throw new Error(`missing page(s) from shards: ${missingPages.join(", ")}`);
    }
    const declaredSet = new Set(declaredAllPages);
    const extraPages = [...pageMap.keys()].filter((p) => !declaredSet.has(p));
    if (extraPages.length > 0) {
      throw new Error(`unexpected page(s) not in allPages: ${extraPages.join(", ")}`);
    }
  }

  const canonical = pageOrder ?? declaredAllPages ?? DEFAULT_PAGES;
  const mergedPages: Record<string, PageMetrics> = {};
  for (const path of canonical) {
    const metrics = pageMap.get(path);
    if (metrics !== undefined) mergedPages[path] = metrics;
  }
  for (const [path, metrics] of pageMap) {
    if (!(path in mergedPages)) mergedPages[path] = metrics;
  }

  const mergedOptions: Results["options"] = { ...first.options };
  delete mergedOptions.shard;
  delete mergedOptions.allPages;
  mergedOptions.pages = Object.keys(mergedPages);
  if (orderedShards.some((s) => s.options.readyFallback === true)) {
    mergedOptions.readyFallback = true;
  } else {
    delete mergedOptions.readyFallback;
  }

  return {
    ...(first.label !== undefined ? { label: first.label } : {}),
    options: mergedOptions,
    pages: mergedPages,
  };
}

export function parseMergeArgs(argv: string[]): MergeOptions {
  const o: MergeOptions = {
    prFiles: [],
    baseFiles: [],
    out: "perf-results.json",
    failOnRegression: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const takeOne = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${k} requires a value`);
      return v;
    };
    const takeMany = () => {
      const items: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        items.push(argv[++i]);
      }
      if (items.length === 0) throw new Error(`${k} requires at least one file path`);
      return items;
    };
    if (k === "--pr") o.prFiles.push(...takeMany());
    else if (k === "--base") o.baseFiles.push(...takeMany());
    else if (k === "--out") o.out = takeOne();
    else if (k === "--compare-out") o.compareOut = takeOne();
    else if (k === "--markdown") o.markdown = takeOne();
    else if (k === "--fail-on-regression") o.failOnRegression = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (o.prFiles.length === 0) throw new Error("--pr requires at least one shard result file");
  if (o.compareOut && o.baseFiles.length === 0) throw new Error("--compare-out requires --base");
  return o;
}

export function runMerge(o: MergeOptions): MergeRunOutput {
  const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Results;
  const pr = mergeResults(o.prFiles.map(readJson));
  let base: Results | undefined;
  if (o.baseFiles.length > 0) {
    base = mergeResults(o.baseFiles.map(readJson));
    const prKeys = Object.keys(pr.pages);
    const baseKeys = Object.keys(base.pages);
    if (!sameStringArray(prKeys, baseKeys)) {
      throw new Error(`page mismatch between PR (${prKeys.join(", ")}) and base (${baseKeys.join(", ")})`);
    }
  }
  writeFileSync(o.out, JSON.stringify(pr, null, 2));
  if (base && o.compareOut) {
    writeFileSync(o.compareOut, JSON.stringify(base, null, 2));
  }
  const text = markdown(pr, base);
  if (o.markdown) {
    writeFileSync(o.markdown, text + "\n");
  }
  const worse = base ? countWorse(pr, base) : 0;
  const exitCode = o.failOnRegression && worse > 0 ? 1 : 0;
  return { pr, base, markdown: text, worse, exitCode };
}

function main() {
  const o = parseMergeArgs(process.argv.slice(2));
  const result = runMerge(o);
  console.log(result.markdown);
  if (result.exitCode !== 0) process.exit(result.exitCode);
}

if (process.argv[1] && /merge\.(ts|js)$/.test(process.argv[1])) {
  try {
    main();
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
}
