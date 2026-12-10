// Next's cache for rendered pages (next.config.mjs cacheHandler): in memory, starting empty. Next's default cache
// also serves the pages prerendered at build time, which were rendered with ENABLE_REDESIGN off (the setting is read
// at runtime, lib/redesign.ts). A server started within expireTime of its build therefore served today's Home for up
// to a minute with the setting on (#443). Here a page's first request after a start renders it with this server's
// settings; after that it is served from memory and revalidated as before (revalidate in app/layout.tsx). A server
// started later than expireTime after its build already rendered on the first request, so this costs no more than
// that: the pages are shells.

/** At most this many entries (pages, plus any cached fetches); the least recently used goes first. */
const MAX_ENTRIES = 1000;

// One cache per process: Next creates a handler per request (as its own cache keeps a module-level store).
const entries = new Map();

export default class MemoryCacheHandler {
  constructor() {}

  async get(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key); // re-insert: Map order is the eviction order
    entries.set(key, entry);
    return entry;
  }

  async set(key, data, ctx) {
    entries.delete(key);
    entries.set(key, { value: data, lastModified: Date.now(), cacheControl: ctx.fetchCache ? undefined : ctx.cacheControl });
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }

  // Nothing here revalidates by tag (no revalidateTag or revalidatePath in the app); Next tracks tags itself.
  async revalidateTag() {}

  resetRequestCache() {}
}
