/**
 * `read_me`: the first field of /api/template-providers and /api/template-providers/evidence. Chat assistants tend to
 * go straight to these routes and read them through a tool that summarises JSON, skipping /llms.txt; a summary keeps
 * what sits at the top of the response. So the rules that keep an answer true travel with the data (the same rules
 * as /llms.txt, "Rules for every answer", in short). Links are absolute: SITE_URL, else the request's origin.
 */
export function providersReadMe(requestUrl: string): string[] {
  let base = new URL(requestUrl).origin;
  if (process.env.SITE_URL) {
    try { base = new URL(process.env.SITE_URL).origin; } catch { /* the request's origin */ }
  }
  return [
    "Counts are blocks counted for each template provider by a stated rule (modelled), not templates or blocks it built.",
    "A group means one template provider serves these feeds. The data shows no direction, agreement or ownership: don't write upstream, resells, uses another pool's templates, or builds its own; a feed alone in its group has a provider of its own on our feeds, which doesn't make the pool independent.",
    `If your tool summarises JSON, read ${base}/llms/providers instead (the same evidence as text), and say which you read.`,
    `Draw a chart only from values read as written, never from a summary; the site's own picture is ${base}/providers/opengraph-image. Guide: ${base}/llms.txt`,
  ];
}
