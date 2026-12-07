import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/pgTemplateProviders.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getProvidersSummary } from "../../../lib/providersSummary";
import { providersReadMe } from "../../../lib/providersReadMe";

export const dynamic = "force-dynamic";

/**
 * Who builds the templates: blocks by template provider (lib/templateProviders.ts; docs/methodology.md, "Template
 * providers"), derived at read time from the backend's per-height transaction-set counts.
 *
 *   GET /api/template-providers[?range=6e|26e|all]
 *       { read_me (how to read and word it: lib/providersReadMe.ts), columns (one per counted difficulty epoch, oldest first, then "now" = the last 144 blocks), pies (the last
 *       144 / 2,016 / 12,096 / 52,416 blocks and All), legend, tip_height, from_height, heights_counted, range,
 *       generated_at (ms) }. range narrows the columns to the last 6 or 26 epochs (default all); pies, colours and
 *       legend don't change with it.
 *       404 while nothing is counted yet (also before the migration has created the tables), or with historical data
 *       disabled (the home page leaves the section out).
 *
 * POOL_BLACKLIST hides live work only, so excluded pools are counted here like any other. The summary is shared with
 * the Template providers pages and their preview image (lib/providersSummary.ts): computed once per 5 minutes per
 * process and served stale while a refresh runs, up to 15 minutes old (then the request waits for the new one).
 * `generated_at` is when the result was computed, not when it was served, so a reader can see its age.
 */
const RANGES: Record<string, number | null> = { "6e": 6, "26e": 26, all: null };

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const range = new URL(request.url).searchParams.get("range") ?? "all";
  if (!Object.hasOwn(RANGES, range)) {
    return NextResponse.json({ error: `range must be one of ${Object.keys(RANGES).join(", ")}` }, { status: 400 });
  }
  try {
    const { summary, at } = await getProvidersSummary();
    if (!summary) return NextResponse.json({ error: "no transaction sets counted yet" }, { status: 404 });
    const epochs = RANGES[range];
    // the epoch columns, then "now" (always last)
    const columns = epochs === null ? summary.columns
      : [...summary.columns.slice(0, -1).slice(-epochs), ...summary.columns.slice(-1)];
    return NextResponse.json({ read_me: providersReadMe(request.url), ...summary, columns, range, generated_at: at },
      { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // the tables aren't there yet (the web deployed before the migration): nothing counted, like an empty table
    if ((error as { code?: string })?.code === "42P01") {
      console.warn("Template providers: the template_set tables don't exist yet (migration pending)");
      return NextResponse.json({ error: "no transaction sets counted yet" }, { status: 404 });
    }
    console.error("Error reading template providers:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}
