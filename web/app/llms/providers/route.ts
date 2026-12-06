/**
 * GET /llms/providers: which feeds share a template provider, and on what evidence, for the last full difficulty epoch
 * and the current one (lib/providersGuide.ts), as Markdown served as text/plain, like /llms.txt. It is the data of
 * /api/template-providers/evidence in sentences and tables: some chat assistants can't fetch the JSON routes, and
 * some read JSON through a tool that summarises it, but both can read text.
 *
 * Excluded pools (POOL_BLACKLIST) are included, as in /api/template-providers and the evidence route: these are counts
 * of finished heights (history); the page says so. Links are absolute, from the site's origin (SITE_URL, else the
 * request). The evidence is cached per process (lib/providersEvidence.ts): the current epoch at most every 5 minutes,
 * never more than 15 minutes old. One content type for every client: the edge caches by URL, not by Accept.
 *
 * A page that can't be computed says so in words, with a status that isn't 200 (404: historical data disabled, or
 * nothing counted; 503: the read failed), so an assistant has a sentence to repeat and not a blank to fill in.
 */
import { siteOrigin } from '@/lib/forksShare';
import { loadGuideEvidence } from '@/lib/providersEvidence';
import { providersGuide } from '@/lib/providersGuide';

export const dynamic = 'force-dynamic';

const text = (body: string, status: number, maxAge: number) => new Response(body, {
  status,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store' },
});
const UNAVAILABLE = '# Template providers: which feeds share one, and on what evidence\n\n';

export async function GET(request: Request) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  try {
    const evidence = await loadGuideEvidence();
    if (!evidence) {
      return text(`${UNAVAILABLE}This deployment serves no historical data, so this page has nothing to state. Say that you could not read it; don't answer from memory.\n`, 404, 0);
    }
    const body = providersGuide({ origin, last: evidence.last, current: evidence.current, currentEpoch: evidence.current_epoch });
    return evidence.last || evidence.current ? text(body, 200, 60) : text(body, 404, 0);
  } catch (error: unknown) {
    // the tables aren't there yet (the web deployed before the migration): nothing counted
    if ((error as { code?: string })?.code === '42P01') {
      return text(providersGuide({ origin, last: null, current: null, currentEpoch: null }), 404, 0);
    }
    console.error('llms/providers: reading the evidence failed:', error);
    return text(`${UNAVAILABLE}This page could not be computed just now. Say that you could not read it, and try again in a few minutes; don't answer from memory.\n`, 503, 0);
  }
}
