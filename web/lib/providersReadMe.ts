/**
 * `read_me`: the first field of /api/template-providers and /api/template-providers/evidence. Chat assistants tend to
 * go straight to these routes and read them through a tool that summarises JSON, skipping /llms.txt; a summary keeps
 * what sits at the top of the response. So the rules that keep an answer true travel with the data (the same rules
 * as /llms.txt, "Rules for every answer", in short). Links are absolute, from the site's origin as /llms.txt finds it
 * (lib/forksShare.ts siteOrigin): SITE_URL, else the forwarded host the request came in on, else the request's URL
 * (behind the proxy that is the pod's own localhost, so it comes last).
 */
export function requestOrigin(request: Request): string {
  if (process.env.SITE_URL) {
    try { return new URL(process.env.SITE_URL).origin; } catch { /* fall through to the request */ }
  }
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  const host = first(request.headers.get("x-forwarded-host")) ?? first(request.headers.get("host"));
  if (host) {
    const proto = first(request.headers.get("x-forwarded-proto")) ?? "http";
    try { return new URL(`${proto}://${host}`).origin; } catch { /* the request's URL */ }
  }
  return new URL(request.url).origin;
}

export function providersReadMe(request: Request): string[] {
  const base = requestOrigin(request);
  return [
    "Counts are blocks counted for each template provider by a stated rule (modelled), not templates or blocks it built.",
    "A group means one template provider serves these feeds. The data shows no direction, agreement or ownership: don't write upstream, resells, uses another pool's templates, or builds its own; a feed alone in its group has a provider of its own on our feeds, which doesn't make the pool independent.",
    `If your tool summarises JSON, read ${base}/llms/providers instead (the same evidence as text), and say which you read.`,
    `Draw a chart only from values read as written, never from a summary; the site's own picture is ${base}/providers/opengraph-image. Guide: ${base}/llms.txt`,
  ];
}
