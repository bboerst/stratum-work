/**
 * GET /llms.txt: the short guide for AI agents and scripts (lib/agentGuide.ts agentGuide), as Markdown served as
 * text/plain so a browser shows it. Every page's HTML points here (app/layout.tsx). It is kept short so a fetch tool
 * that summarises pages keeps all of it; the full reference is /llms/guide, by section.
 *
 * Links are absolute, from the site's origin (SITE_URL, else the request). The tip is read at most once a minute per
 * process (lib/agentGuideTip.ts). One content type for every client: the edge caches by URL, not by Accept.
 */
import { agentGuide } from '@/lib/agentGuide';
import { guideTipHeight } from '@/lib/agentGuideTip';
import { siteOrigin } from '@/lib/forksShare';
import { getStreamEndpoint } from '@/lib/streamEndpoint';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  const body = agentGuide({ origin, tipHeight: await guideTipHeight(), streamEndpoint: getStreamEndpoint() });
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
