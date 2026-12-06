// Relative imports so the route and the pages using it can be unit-tested (lib/__tests__/templateProvidersRoute.test.ts)
import { enableHistoricalData } from "./db/blocks";
import { getTemplateProviderInputs } from "./db/template-providers";
import { deriveTemplateProviders, ownCreatorPrefixes, type TemplateProviders } from "./templateProviders";

/**
 * The template providers summary (lib/templateProviders.ts), shared by /api/template-providers and the Template
 * providers pages (link previews, the preview image): computed once per SUMMARY_MS per process and served stale while
 * a refresh runs, up to STALE_MAX_MS old (then the request waits for the new one; lib/forksSummary.ts has the reason).
 *
 * POOL_BLACKLIST hides live work only, so excluded pools are counted like any other: the transaction sets are counted
 * per height once its receive window has closed (history). POOL_OWN_TEMPLATE_CREATORS (comma-separated prefixes,
 * default none) names the DATUM template creators that are a pool's own template servers: their blocks count as the
 * pool's, not as miner-built.
 */
export const SUMMARY_MS = 5 * 60_000;
export const STALE_MAX_MS = 3 * SUMMARY_MS;

/** A computed summary (null: nothing counted yet) and when it was computed (ms). */
export interface ProvidersResult { summary: TemplateProviders | null; at: number }
interface Entry { at: number; promise: Promise<ProvidersResult>; settled: ProvidersResult | null; fallback: ProvidersResult | null }
// On globalThis: Next.js bundles the API route, the pages and the image routes separately, each with its own copy of
// this module, and one summary per process is the point (a link preview would otherwise derive it again). Tests delete
// it to start cold.
const store = globalThis as { __templateProvidersSummary?: { current: Entry | null } };
const cache = (store.__templateProvidersSummary ??= { current: null });

function refresh(now: number, fallback: ProvidersResult | null): Entry {
  const entry: Entry = {
    at: now, settled: null, fallback,
    promise: getTemplateProviderInputs([])
      .then(inputs => ({ summary: deriveTemplateProviders({ ...inputs, ownCreatorPrefixes: ownCreatorPrefixes() }), at: Date.now() })),
  };
  entry.promise.then(r => { entry.settled = r; }, () => {
    // Don't keep a failure: serve the previous result (if any) as stale, so the next request retries.
    if (cache.current !== entry) return;
    cache.current = fallback ? { at: 0, promise: Promise.resolve(fallback), settled: fallback, fallback: null } : null;
  });
  cache.current = entry;
  return entry;
}

/** The summary and when it was computed (callers check enableHistoricalData first: this reads the database). */
export async function getProvidersSummary(): Promise<ProvidersResult> {
  const now = Date.now();
  const current = cache.current;
  // the previous result is only a fallback when it has something counted
  const previous = current?.settled?.summary ? current.settled : current?.fallback ?? null;
  const entry = !current || now - current.at > SUMMARY_MS ? refresh(now, previous) : current;
  if (entry.settled) return entry.settled;
  return entry.fallback && now - entry.fallback.at <= STALE_MAX_MS ? entry.fallback : entry.promise;
}

/**
 * The summary for the pages, or null when there is none to read: historical data disabled (no database touched),
 * nothing counted yet, or the read failed (logged; a page then renders without it rather than failing).
 */
export async function loadProviders(): Promise<TemplateProviders | null> {
  if (!enableHistoricalData) return null;
  try {
    return (await getProvidersSummary()).summary;
  } catch (error) {
    // the tables aren't there yet (the web deployed before the migration): nothing counted
    if ((error as { code?: string })?.code !== "42P01") console.error("Error reading template providers:", error);
    return null;
  }
}
