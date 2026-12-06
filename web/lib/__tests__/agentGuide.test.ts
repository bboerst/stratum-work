/**
 * The guide served at /llms.txt (lib/agentGuide.ts) and its route: absolute links on the site's origin, per-height
 * links at the tip (a placeholder without one), every API route it names existing under app/api/, and a response
 * every client gets with the same content type, with or without a database.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOCS_RAW_URL, GUIDE_API_ROUTES, REPO_URL, agentGuide } from '../agentGuide';

const apiDir = (name: string) => fileURLToPath(new URL(`../../app/api/${name}/route.ts`, import.meta.url));

describe('agentGuide', () => {
  it('links every route as an absolute URL on the origin, per-height ones at the tip', () => {
    const text = agentGuide({ origin: 'https://example.org/', tipHeight: 979045 });
    expect(text.startsWith('# stratum.work\n')).toBe(true);
    expect(text).toContain('https://example.org/api/template-providers?range=6e');
    expect(text).toContain('https://example.org/api/mining-notify?height=979045');
    expect(text).toContain('https://example.org/api/block-template-matches?height=979045');
    expect(text).toContain('https://example.org/api/block-pool-first-seen?height=979046');   // the next height
    expect(text).toContain('height 979,045');
    expect(text).not.toContain('HEIGHT');
    expect(text).not.toContain('example.org//');
  });

  it('says where to get a height when the tip is unknown', () => {
    for (const tipHeight of [undefined, null, 0, 1.5]) {
      const text = agentGuide({ origin: 'http://localhost:3000', tipHeight });
      expect(text).toContain('http://localhost:3000/api/mining-notify?height=HEIGHT');
      expect(text).toContain('http://localhost:3000/api/block-pool-first-seen?height=HEIGHT+1');
      expect(text).toContain('Take the current height from http://localhost:3000/api/blocks?n=1');
    }
  });

  it('points at the configured stream, on this origin or another host', () => {
    expect(agentGuide({ origin: 'https://example.org' })).toContain('| https://example.org/api/stream |');
    expect(agentGuide({ origin: 'https://example.org', streamEndpoint: 'https://stream.example.org/api/stream' }))
      .toContain('| https://stream.example.org/api/stream |');
  });

  it('names only API routes that exist, and every one it lists', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 1 });
    const named = new Set([...text.matchAll(/\/api\/([a-z-]+)/g)].map(m => m[1]));
    expect([...named].sort()).toEqual([...GUIDE_API_ROUTES].sort());
    for (const name of named) expect(existsSync(apiDir(name)), `app/api/${name}/route.ts`).toBe(true);
  });

  it('links pages that exist, and says when a picture belongs in an answer', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 979045 });
    const pages = new Set([...text.matchAll(/https:\/\/example\.org\/(height|forks|timing|sankey)\b/g)].map(m => m[1]));
    expect([...pages].sort()).toEqual(['forks', 'height', 'sankey', 'timing']);
    for (const page of pages) expect(existsSync(fileURLToPath(new URL(`../../app/${page}`, import.meta.url))), `app/${page}`).toBe(true);
    expect(text).toContain('https://example.org/height/979045');
    // the fork card is a real route (app/forks/[height]/opengraph-image.tsx)
    expect(text).toContain('https://example.org/forks/<height>/opengraph-image');
    expect(existsSync(fileURLToPath(new URL('../../app/forks/[height]/opengraph-image.tsx', import.meta.url)))).toBe(true);
    expect(text).toContain('Never add one for its own sake');
  });

  it('names methodology sections that exist', () => {
    const doc = (name: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url)), 'utf8');
    expect(doc('glossary.md')).toContain('template provider');
    const methodology = doc('methodology.md');
    const text = agentGuide({ origin: 'https://example.org' });
    const sections = [...text.matchAll(/[Mm]ethodology, "([^"]+)"/g)].map(m => m[1]);
    expect(new Set(sections)).toEqual(new Set([
      'Clocks', 'Kinds of values', 'Blocks', 'Forks', 'Template providers', 'Pools excluded from the live site',
      'Who a template pays', 'What is recorded',
    ]));
    for (const section of sections) expect(methodology, section).toContain(`\n## ${section}\n`);
  });

  it('puts the rules for an answer first, where a summarising fetch tool keeps them', () => {
    const text = agentGuide({ origin: 'https://example.org' });
    const at = (heading: string) => { const i = text.indexOf(`\n## ${heading}\n`); expect(i, heading).toBeGreaterThan(0); return i; };
    expect(at('Rules for every answer')).toBeLessThan(at('What the data is'));
    expect(at('What the data cannot show')).toBeLessThan(at('Small routes'));
    expect(text).toContain(`Don't write "upstream", "gets Pool A's templates", "colludes with" or "owns"`);
    expect(text).toContain(`Don't call a pool "independent".`);
    expect(text).toContain('It is a label: it does not say that pool runs the provider');
    expect(text).toContain('The last full epoch is the one before it.');
    // the first rule is the one that stops an answer made without the data, and what is routine is spelled out
    expect(text).toMatch(/## Rules for every answer\n\n1\. \*\*No data, no answer\.\*\*/);
    expect(text).toContain('https://example.org/api/blocks?n=1 first, and give its height and block hash');
    expect(at('Routine, not a finding')).toBeLessThan(at('Small routes'));
    expect(text).toContain('**Feeds share the same first transaction.**');
  });

  it('states the limits an answer must respect, and links the methodology and glossary', () => {
    const text = agentGuide({ origin: 'https://example.org' });
    expect(text).toContain('A template does not list its transactions');
    expect(text).toContain('Identical transaction sets show a shared template provider and nothing more');
    expect(text).toContain('Two feeds in one group need not share sets with each other directly');
    expect(text).toContain(`${DOCS_RAW_URL}/methodology.md`);
    expect(text).toContain(`${DOCS_RAW_URL}/glossary.md`);
    expect(text).toContain(`${REPO_URL}/issues`);
  });
});

async function loadRoute(getHighestBlock: () => Promise<{ height: number } | null>, origin?: URL) {
  vi.resetModules();
  const highest = vi.fn(getHighestBlock);
  vi.doMock('../db/blocks', () => ({ getHighestBlock: highest }));
  vi.doMock('../forksShare', () => ({ siteOrigin: async () => origin }));
  const route = await import('../../app/llms.txt/route');
  return { route, highest };
}

describe('GET /llms.txt', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('../db/blocks');
    vi.doUnmock('../forksShare');
  });

  it("serves the guide as plain text on the site's origin, cacheable, reading the tip once", async () => {
    const { route, highest } = await loadRoute(async () => ({ height: 979045 }), new URL('https://example.org'));
    const res = await route.GET(new Request('http://internal:3000/llms.txt', { headers: { accept: 'text/markdown' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const text = await res.text();
    expect(text).toContain('https://example.org/api/analysis-data?height=979045');
    expect(text).not.toContain('internal:3000');
    await route.GET(new Request('http://internal:3000/llms.txt'));
    expect(highest).toHaveBeenCalledTimes(1);
  });

  it('still answers when the database has no block or the read fails', async () => {
    for (const read of [async () => null, async () => { throw new Error('down'); }]) {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { route } = await loadRoute(read);
      const res = await route.GET(new Request('http://localhost:3000/llms.txt'));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('http://localhost:3000/api/mining-notify?height=HEIGHT');
      error.mockRestore();
    }
  });

  it('uses the configured stream endpoint', async () => {
    vi.stubEnv('STREAM_ENDPOINT', 'https://stream.example.org/api/stream');
    const { route } = await loadRoute(async () => null, new URL('https://example.org'));
    expect(await (await route.GET(new Request('http://x/llms.txt'))).text()).toContain('| https://stream.example.org/api/stream |');
  });
});
