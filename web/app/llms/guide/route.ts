/**
 * GET /llms/guide: the full reference for AI agents (lib/agentGuide.ts agentReference): its introduction and a link
 * to each section (/llms/guide/<section>), so a client fetches only what it needs; /llms/guide/all is the whole.
 * Text, like /llms.txt.
 */
import { agentReference, referenceSections } from '@/lib/agentGuide';
import { guideTipHeight } from '@/lib/agentGuideTip';
import { siteOrigin } from '@/lib/forksShare';
import { getStreamEndpoint } from '@/lib/streamEndpoint';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  const text = agentReference({ origin, tipHeight: await guideTipHeight(), streamEndpoint: getStreamEndpoint() });
  const [intro, ...sections] = referenceSections(text);
  const body = `${intro.text}\n## Sections\n\nFetch the one you need; all of it: ${origin}/llms/guide/all (about ${Math.round(text.length / 1000)} KB).\n\n${sections.map(s => `- ${s.title.replace(/`/g, '')}: ${origin}/llms/guide/${s.slug} (${(s.text.length / 1000).toFixed(1)} KB)`).join('\n')}\n`;
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
}
