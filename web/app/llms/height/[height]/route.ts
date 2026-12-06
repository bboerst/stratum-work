/**
 * GET /llms/height/<h> and /llms/height/last: one block height for AI agents, as Markdown served as text/plain (as
 * /llms.txt is): the height digest (lib/heightDigest.ts, /api/height-digest) written out in sentences and short
 * tables (lib/heightDigestText.ts). For clients that can't fetch the JSON routes, or read JSON through a tool that
 * summarises it. `last` is the active chain's tip.
 *
 * The same rules as the JSON route: past heights count against the per-client budget (HEIGHT_RATE_LIMIT), a pool
 * excluded from the live site has its feed left out above our tip, and no template is served. Errors are text too.
 * Links are absolute, from the site's origin (SITE_URL, else the request).
 */
import { enableHistoricalData, getHighestBlock } from '@/lib/db/blocks';
import { siteOrigin } from '@/lib/forksShare';
import { getHeightDigest, requestedHeight, UNFINISHED_TTL_MS } from '@/lib/heightDigest';
import { heightDigestText, heightDigestUnavailableText } from '@/lib/heightDigestText';
import { limitPastHeight } from '@/lib/heightRateLimit';

export const dynamic = 'force-dynamic';

const text = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

export async function GET(request: Request, context: { params: Promise<{ height: string }> }) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  if (!enableHistoricalData) return text(heightDigestUnavailableText(origin), 404);
  try {
    const { height: raw } = await context.params;
    const height = await requestedHeight(raw);
    if (height === 'invalid') return text(`Not a block height: use ${origin}/llms/height/<height> with a positive integer, or ${origin}/llms/height/last for the tip.\n`, 400);
    if (height === 'no-tip') return text('No block is stored yet.\n', 404);
    // Past heights per client (HEIGHT_RATE_LIMIT, off by default)
    const limited = await limitPastHeight(request, height, () => getHighestBlock().then(b => b ? Number(b.height) : null));
    if (limited) {
      const wait = limited.headers.get('Retry-After') ?? '60';
      return text(`Too many past heights from this client; try again in ${wait} s. The tip is always free: ${origin}/llms/height/last\n`, 429, { 'Retry-After': wait });
    }
    const { digest, ttl_ms } = await getHeightDigest(height);
    // "last" names another height as soon as a block arrives: never kept longer than a height that can still change
    const maxAge = Math.round((raw === 'last' ? Math.min(ttl_ms, UNFINISHED_TTL_MS) : ttl_ms) / 1000);
    return text(heightDigestText(digest, { origin }), 200, { 'Cache-Control': `public, max-age=${maxAge}` });
  } catch (error: unknown) {
    console.error('Error computing a height digest:', error);
    return text('The height digest could not be computed.\n', 500);
  }
}
