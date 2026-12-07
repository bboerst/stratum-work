/**
 * GET /llms/forks: the Forks view for AI agents, as Markdown served as text/plain (as /llms.txt and /llms/providers
 * are): invalid work first, then recent forks and counts by kind (lib/forksGuide.ts), from the all-history summary
 * the Forks pages and /api/forks share (lib/forksSummary.ts: computed at most every 5 minutes per process). For a
 * client that can't fetch JSON or reads it through a tool that summarises it. Not a per-height route, so not budgeted.
 *
 * Links are absolute, from the site's origin (SITE_URL, else the request's forwarded host). Errors are sentences with
 * a status that isn't 200, so an assistant has something true to repeat.
 */
import { enableHistoricalData } from "@/lib/db/blocks";
import { forksGuide } from "@/lib/forksGuide";
import { getSummary } from "@/lib/forksSummary";
import { siteOrigin } from "@/lib/forksShare";

export const dynamic = "force-dynamic";

const text = (body: string, status: number, maxAge: number) => new Response(body, {
  status,
  headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store" },
});
const TITLE = "# Forks and invalid work\n\n";

export async function GET(request: Request) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  if (!enableHistoricalData) {
    return text(`${TITLE}This deployment serves no historical data, so this page has nothing to state. Say that you could not read it; don't answer from memory.\n`, 404, 0);
  }
  try {
    const s = await getSummary("all-lite");
    if (!s.supported || !s.episodes) {
      return text(`${TITLE}Forks aren't recorded on this deployment yet. Say that you could not read them; don't answer from memory.\n`, 404, 0);
    }
    const body = forksGuide({ origin, episodes: s.episodes, tipHeight: s.tip_height ?? null, fromHeight: s.from_height ?? null, generatedAt: s.generated_at ?? null });
    return text(body, 200, 60);
  } catch (error: unknown) {
    console.error("llms/forks: reading the forks summary failed:", error);
    return text(`${TITLE}This page could not be computed just now. Say that you could not read it, and try again in a few minutes; don't answer from memory.\n`, 503, 0);
  }
}
