// Next's cache for rendered pages (next.config.mjs cacheHandler): in memory, starting empty, so a server never writes
// into .next (the filesystem may be read-only) and renders each page fresh on first request with its runtime settings.
// After that it is served from memory and revalidated as usual (revalidate in app/layout.tsx).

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
