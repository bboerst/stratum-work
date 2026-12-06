/**
 * GET /llms.txt: the guide for AI agents and scripts (lib/agentGuide.ts), as Markdown served as text/plain so a
 * browser shows it. Every page's HTML points here (app/layout.tsx): the pages themselves render in the browser, so a
 * client that doesn't run JavaScript finds nothing else to read.
 *
 * Links are absolute, from the site's origin (SITE_URL, else the request). The tip comes from the database, read at
 * most once per TIP_MS per process; without it (no database, or a failed read) the guide says where to get a height.
 * One content type for every client: the edge caches by URL, not by Accept.
 */
import { agentGuide } from '@/lib/agentGuide';
import { getHighestBlock } from '@/lib/db/blocks';
import { siteOrigin } from '@/lib/forksShare';
import { getStreamEndpoint } from '@/lib/streamEndpoint';

export const dynamic = 'force-dynamic';

const TIP_MS = 60_000;
let tip: { at: number; height: number | null } | undefined;

async function tipHeight(): Promise<number | null> {
  if (tip && Date.now() - tip.at < TIP_MS) return tip.height;
  let height: number | null = null;
  try {
    const block = await getHighestBlock();
    if (typeof block?.height === 'number') height = block.height;
  } catch (error) {
    console.error('llms.txt: reading the tip failed:', error);
  }
  tip = { at: Date.now(), height };
  return height;
}

export async function GET(request: Request) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  const body = agentGuide({ origin, tipHeight: await tipHeight(), streamEndpoint: getStreamEndpoint() });
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
