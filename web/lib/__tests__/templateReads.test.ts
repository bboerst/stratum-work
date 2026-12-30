import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Templates are stored once per collector connection: a new read counts through templates_dedup() (what the site
// shows: one stream per pool) or classifies with templates_copies(), bounded by height_window() values. These files
// read the table directly and predate this check (or need per-connection / transaction-set reads directly over
// height_window() bounds without templates_dedup()'s stream collapse or templates_copies()'s heavy window functions:
// template-top.ts joins DISTINCT (height, feed, prev_hash, branches, branch_count) to template_decodes, and
// delivery-spread.ts reads DISTINCT ON (height, source_id) first-seen timing per direct connection filtered by
// timing_source(s.kind) and bitcoin_parents); a new one doesn't join the list without a reason in review.
const DIRECT_READS = new Set([
  "block-providers.ts", "block-template-matches.ts", "connection-prefill.ts", "delivery-spread.ts", "fork-lanes.ts",
  "height-digest.ts", "postgres.ts", "template-top.ts", "unknown-parents.ts",
]);
const dir = join(__dirname, "..", "db");

describe("templates reads", () => {
  it("new data-layer files read templates through templates_dedup()/templates_copies()", () => {
    const direct = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && /\b(FROM|JOIN)\s+templates\b(?!_)/i.test(readFileSync(join(dir, f), "utf8")))
      .filter((f) => !DIRECT_READS.has(f));
    expect(direct, "read templates via templates_dedup()/templates_copies() with height_window() bounds").toEqual([]);
  });
  it("the grandfathered list has no stale entries", () => {
    for (const f of DIRECT_READS) expect(/\b(FROM|JOIN)\s+templates\b(?!_)/i.test(readFileSync(join(dir, f), "utf8")), f).toBe(true);
  });
});
