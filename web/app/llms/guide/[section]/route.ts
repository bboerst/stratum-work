/**
 * GET /llms/guide/<section>: one section of the full reference (lib/agentGuide.ts referenceSections), or `all`.
 * Text, like /llms.txt. An unknown section is a 404 that lists the sections.
 */
import { agentReference, referenceSections } from '@/lib/agentGuide';
import { guideTipHeight } from '@/lib/agentGuideTip';
import { siteOrigin } from '@/lib/forksShare';
import { getStreamEndpoint } from '@/lib/streamEndpoint';

export const dynamic = 'force-dynamic';

const text = (body: string, status = 200) => new Response(body, {
  status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': status === 200 ? 'public, max-age=300' : 'no-store' },
});

export async function GET(request: Request, context: { params: Promise<{ section: string }> }) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  const { section } = await context.params;
  const full = agentReference({ origin, tipHeight: await guideTipHeight(), streamEndpoint: getStreamEndpoint() });
  if (section === 'all') return text(full);
  const sections = referenceSections(full);
  const found = sections.find(s => s.slug === section);
  if (found) return text(`${found.text}\nThe short guide: ${origin}/llms.txt · All sections: ${origin}/llms/guide\n`);
  return text(`No section "${section.slice(0, 80)}" in the reference. The sections:\n\n${sections.map(s => `- ${origin}/llms/guide/${s.slug}`).join('\n')}\n`, 404);
}
