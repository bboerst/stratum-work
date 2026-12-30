import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getTipDisagreementInputs } from "../../../lib/db/tip-disagreement";
import { deriveTipDisagreement, WINDOWS, type TipDisagreement } from "../../../lib/tipDisagreement";

export const dynamic = "force-dynamic";

/**
 * Per-pool connection tip disagreement, for the /v/tip-disagreement visual (lib/tipDisagreement.ts;
 * docs/methodology.md, "Tip disagreement"):
 *
 *   GET /api/tip-disagreement[?n=24|72|144]
 *       { from_height, to_height, tip_height, blocks, lag_threshold_ms, generated_at (ms),
 *         pools: [{ pool, observed_heights, missing_heights, timed_conns, vpn_conns, affected_heights,
 *                   reversion_heights, old_tip_heights, stale_parent_heights, flagged_templates, flagged_conns,
 *                   max_lag_ms, median_lag_ms, events: [...] }],
 *         coverage: { pools_observed, multi_conn_pools, single_conn_pools, vpn_only_pools, pools_with_vpn,
 *                     heights_with_data },
 *         filtered: { brief_lag_templates, resend_templates, reconnect_templates } }
 *       404 when no blocks are stored yet (tip unknown, fail closed) or with historical data disabled.
 *
 * Single-flight refresh per window per process, cached for CACHE_MS and served stale while refreshing. Underneath,
 * finished heights are cached individually so steady-state refreshes scan only newly mined heights.
 */
const CACHE_MS = 5 * 60_000;

type Body = TipDisagreement & { generated_at: number };
interface Entry {
  at: number;
  promise: Promise<Body | null>;
  settled: Body | null;
}

const store = globalThis as { __tipDisagreement?: Map<number, Entry | null> };
const cache = (store.__tipDisagreement ??= new Map());

function refresh(n: number, now: number): Entry {
  const previous = cache.get(n)?.settled ?? null;
  const entry: Entry = {
    at: now,
    settled: previous,
    promise: getTipDisagreementInputs(n).then((i) => (i ? { ...deriveTipDisagreement(i), generated_at: Date.now() } : null)),
  };
  entry.promise.then(
    (r) => {
      entry.settled = r;
    },
    () => {
      if (cache.get(n) === entry) {
        cache.set(n, previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null);
      }
    },
  );
  cache.set(n, entry);
  return entry;
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const nParam = new URL(request.url).searchParams.get("n");
  const n = nParam === null ? WINDOWS[0] : Number(nParam);
  if (!Number.isInteger(n) || !(WINDOWS as readonly number[]).includes(n)) {
    return NextResponse.json({ error: `n must be one of ${WINDOWS.join(", ")}` }, { status: 400 });
  }
  try {
    const now = Date.now();
    const current = cache.get(n);
    const entry = !current || now - current.at > CACHE_MS ? refresh(n, now) : current;
    const body = entry.settled ?? (await entry.promise);
    if (!body) return NextResponse.json({ error: "no blocks recorded yet" }, { status: 404 });
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // Missing table or function (e.g. web deployed against an unmigrated database): treat as empty, never 500.
    if (["42P01", "42883"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "no templates recorded yet" }, { status: 404 });
    }
    console.error("Error reading tip disagreement:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
