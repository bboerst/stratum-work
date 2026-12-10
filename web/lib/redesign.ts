// The redesign (#437) is built behind one runtime setting, off by default, so the site stays as it is while the
// slices land. Read on the server (app/layout.tsx) from ENABLE_REDESIGN, so the same image can run with it on in one
// deployment and off in another. A server renders each page on its first request (cache-handler.mjs), so even the
// pages prerendered at build time, when the setting is off, follow this server's setting from the start (#443).

/** Whether the redesign is on: ENABLE_REDESIGN=true (any case). Anything else, or unset, is off. */
export function redesignEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ENABLE_REDESIGN ?? "").trim().toLowerCase() === "true";
}
