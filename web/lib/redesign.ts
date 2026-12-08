// The redesign (#437) is built behind one runtime setting, off by default, so the site stays as it is while the
// slices land. Read on the server (app/layout.tsx) from ENABLE_REDESIGN, so the same image can run with it on in one
// deployment and off in another. Prerendered pages pick up a change within the layout's revalidate (60 s).

/** Whether the redesign is on: ENABLE_REDESIGN=true (any case). Anything else, or unset, is off. */
export function redesignEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ENABLE_REDESIGN ?? "").trim().toLowerCase() === "true";
}
