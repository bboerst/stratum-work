/**
 * GET /llms/forks/<height>[/<kind>[-<8 hex>]]: one fork episode told feed by feed, for AI agents (lib/forkStoryText.ts),
 * as Markdown served as text/plain. The path is the Forks page's short link (lib/forksPath.ts), so /forks/971185 has
 * its story at /llms/forks/971185. It reads the episode's drill-in, as /api/forks?parent=… does (its feeds' templates
 * within a few minutes of it), cached per process for DRILL_MS. Pools excluded from the live site are history here
 * (at or below the tip), as on the Forks page.
 *
 * Links are absolute, from the site's origin (SITE_URL, else the request's forwarded host). Errors are sentences with a
 * status that isn't 200.
 */
import { enableHistoricalData } from "@/lib/db/blocks";
import { forkStoryText } from "@/lib/forkStoryText";
import { pagePath, parseForksPath, rankAtHeight, selectEpisode } from "@/lib/forksPath";
import { siteOrigin } from "@/lib/forksShare";
import { getSummary } from "@/lib/forksSummary";
import { withHeightConcurrency } from "@/lib/heightConcurrency";
import { realtimeExclusion } from "@/lib/poolBlacklist";
import { getDrill, type Drill } from "@/lib/unknownParents";

export const dynamic = "force-dynamic";

const DRILL_MS = 60_000;
const DRILL_ENTRIES = 20;
interface DrillEntry {
  at: number;
  promise: Promise<Drill>;
  value?: Drill;
}
const drills = new Map<string, DrillEntry>();

const text = (body: string, status: number, maxAge = 0, extra: Record<string, string> = {}) => new Response(body, {
  status,
  headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store", ...extra },
});

export async function GET(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const origin = (await siteOrigin())?.origin ?? new URL(request.url).origin;
  if (!enableHistoricalData) return text("This deployment serves no historical data. Say that you could not read it; don't answer from memory.\n", 404);
  const { path: segments } = await context.params;
  const path = parseForksPath(segments);
  if (!path) return text(`Not a fork episode: use ${origin}/llms/forks/<height>, as the Forks page's ${origin}/forks/<height>. ${origin}/llms/forks lists them.\n`, 400);
  try {
    const s = await getSummary("all-lite");
    const all = s.episodes ?? [];
    const picked = selectEpisode(all, path);
    if (!picked) return text(`No fork episode is recorded at height ${path.height.toLocaleString("en-US")}: an ordinary height, or one before our records. ${origin}/llms/forks lists every episode.\n`, 404, 60);
    const e = picked.episode;
    const render = (drill: Drill, generatedAt: number) => {
      const others = rankAtHeight(all, e.height).filter(x => x.parent !== e.parent)
        .map(x => ({ kind: x.kind, pools: x.pools.length, pagePath: pagePath(x, all, "all") }));
      const body = forkStoryText({ origin, episode: e, drill, pagePath: pagePath(e, all, "all"), others, tipHeight: s.tip_height ?? null, generatedAt });
      return text(body, 200, 60);
    };

    const now = Date.now();
    const cached = drills.get(e.parent);
    // Only a settled cache hit bypasses the concurrency gate; an in-flight miss still goes through the gate (#366).
    if (cached && cached.value !== undefined && now - cached.at <= DRILL_MS) {
      return render(cached.value, now);
    }

    return await withHeightConcurrency(
      request.signal,
      async () => {
        const at = Date.now();
        let entry = drills.get(e.parent);
        if (!entry || at - entry.at > DRILL_MS) {
          const promise = getDrill(e, realtimeExclusion(s.tip_height));
          const fresh: DrillEntry = { at, promise };
          entry = fresh;
          drills.delete(e.parent);
          drills.set(e.parent, fresh);
          while (drills.size > DRILL_ENTRIES) drills.delete(drills.keys().next().value as string);
          promise.then(
            value => { if (drills.get(e.parent) === fresh) fresh.value = value; },
            () => { if (drills.get(e.parent) === fresh) drills.delete(e.parent); },
          );
        }
        const drill = entry.value ?? await entry.promise;
        return render(drill, at);
      },
      {
        onBusy: wait => text(
          `This server is busy loading block templates; try again in ${wait} s. Don't answer from memory.\n`,
          503,
          0,
          { "Retry-After": String(wait) },
        ),
      },
    );
  } catch (error: unknown) {
    console.error("llms/forks/<height>: reading the episode failed:", error);
    return text("This page could not be computed just now. Say that you could not read it, and try again in a few minutes; don't answer from memory.\n", 503);
  }
}
