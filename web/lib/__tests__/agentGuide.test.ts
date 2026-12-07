/**
 * The guide served at /llms.txt (lib/agentGuide.ts) and its route: absolute links on the site's origin, per-height
 * links at the tip (a placeholder without one), every API route it names existing under app/api/, the height digest
 * as the first read for one block (with the same routine observations as the digest's text), and a response every
 * client gets with the same content type, with or without a database.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOCS_RAW_URL, GUIDE_API_ROUTES, REPO_URL, agentGuide } from '../agentGuide';
import { heightDigestText } from '../heightDigestText';
import { digestOf, scenario } from './heightDigestSynthetic';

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
      // the digest takes "last", so its links work without a tip
      expect(text).toContain('http://localhost:3000/llms/height/last (text');
      expect(text).toContain('http://localhost:3000/api/height-digest?height=last');
      expect(text).not.toContain('height-digest?height=HEIGHT');
    }
  });

  it('sends a question about template providers to the evidence, as text first', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 979045 });
    expect(existsSync(fileURLToPath(new URL('../../app/api/template-providers/evidence/route.ts', import.meta.url)))).toBe(true);
    expect(existsSync(fileURLToPath(new URL('../../app/llms/providers/route.ts', import.meta.url)))).toBe(true);
    // named at the top, text before JSON
    const top = text.slice(0, text.indexOf('\n## Rules for every answer\n'));
    expect(top).toContain('**Which feeds share a template provider? Start here:** https://example.org/llms/providers (text');
    expect(top.indexOf('/llms/providers')).toBeLessThan(top.indexOf('/api/template-providers/evidence'));
    // small routes: right after the digest's two rows
    const small = text.slice(text.indexOf('\n## Small routes\n'), text.indexOf('\n## Per-height routes (large)\n'));
    const rows = small.split('\n').filter(l => l.startsWith('| https://'));
    expect(rows[2]).toMatch(/^\| https:\/\/example\.org\/llms\/providers \|/);
    expect(rows[3]).toMatch(/^\| https:\/\/example\.org\/api\/template-providers\/evidence\?epoch=last \|/);
    // the pair counts are served now, and the fields are described
    expect(text).not.toContain('stored but not served yet');
    expect(text).not.toContain('No route maps a feed');
    expect(text).toContain('/api/template-providers/evidence (its `nodes`)');
    expect(text).toContain('### Reading /api/template-providers/evidence');
    // the worked example starts with the evidence
    const ex = text.slice(text.indexOf('### "Which pools might have a relationship?"'));
    expect(ex.split('\n')[2]).toContain('1. GET https://example.org/llms/providers');
  });

  it('has worked examples for one pool and for the newest fork, and documents what the test agents tripped on', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 979045 });
    const ex = (title: string) => text.slice(text.indexOf(`### "${title}"`), text.indexOf('\n### ', text.indexOf(`### "${title}"`) + 4));
    expect(ex('Does Pool B build its own templates?')).toContain('1. GET https://example.org/llms/providers');
    expect(ex('Does Pool B build its own templates?')).toContain("Don't call the pool independent");
    const fork = ex('Show me the most recent fork.');
    expect(fork).toContain('1. GET https://example.org/llms/forks (its recent forks table, newest first) or https://example.org/api/forks?view=strip');
    expect(ex('Show me templates that would have produced invalid blocks.')).toContain('1. GET https://example.org/llms/forks: every episode of invalid work');
    expect(fork).toContain('https://example.org/api/height-digest?height=<height>');
    expect(fork).toContain("don't say which rival block was found first");
    // the strip's columns, one block by height, arrival order, spelling
    expect(text).toContain('`[position, height, kind, invalid, key]`');
    expect(text).toContain('one block: `?height=<height>&n=1`');
    expect(text).toContain('Which feed received a shared set first is not a direction either');
    expect(text).toContain("don't match one against the other by spelling");
    // the providers page and its card replace "no page draws the template providers"
    expect(text).not.toContain('No page draws the template providers yet');
    expect(text).toContain('| https://example.org/providers, or https://example.org/providers/<height>');
    expect(text).toContain('https://example.org/providers/<height>/opengraph-image (PNG, 1,200 × 630)');
    expect(existsSync(fileURLToPath(new URL('../../app/providers/[height]/opengraph-image/route.ts', import.meta.url)))).toBe(true);
    // the last block: analysis-data only when a departure needs it
    expect(ex('Tell me something interesting about the last block.')).toContain('5. Only if a departure needs it');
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

  it('sends a question about one block to the height digest at the tip first, the per-height routes only for detail', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 979045 });
    const digestText = 'https://example.org/llms/height/979045';
    const digestJson = 'https://example.org/api/height-digest?height=979045';
    // both forms exist as routes
    expect(existsSync(apiDir('height-digest'))).toBe(true);
    expect(existsSync(fileURLToPath(new URL('../../app/llms/height/[height]/route.ts', import.meta.url)))).toBe(true);
    // named at the top, before the rules, with /llms/height/last for a client that can't fetch JSON
    const top = text.slice(0, text.indexOf('\n## Rules for every answer\n'));
    expect(top).toContain(`**One block or height? Start here:** ${digestText} (text, about 10 KB) or ${digestJson}`);
    expect(top).toContain('https://example.org/llms/height/last is always the tip, as text');
    // the first rule offers the text tip to a client that can't read JSON, before giving up
    expect(text).toContain('https://example.org/api/blocks?n=1, or https://example.org/llms/height/last (the tip\'s digest, as plain text');
    // first rows of the small routes, with sizes, above every other route
    const small = text.slice(text.indexOf('\n## Small routes\n'), text.indexOf('\n## Per-height routes (large)\n'));
    const rows = small.split('\n').filter(l => l.startsWith('| https://'));
    expect(rows[0]).toMatch(new RegExp(`^\\| ${digestText} \\|.*\\| about 10 KB \\|$`));
    expect(rows[1]).toMatch(new RegExp(`^\\| ${digestJson.replace(/[?]/g, '\\$&')} \\|.*\\| 10 to 13 KB \\|$`));
    expect(small.indexOf(digestJson)).toBeLessThan(small.indexOf('https://example.org/api/blocks?n=20'));
    expect(small).toContain('The per-height routes further down are only for detail the digest doesn\'t hold');
    // the worked example for a block starts with the digest, and "nothing departs" is an answer
    const example = text.slice(text.indexOf('### "Tell me something interesting about the last block."'));
    expect(example).toMatch(new RegExp(`^### .*\\n\\n1\\. GET ${digestText} `));
    expect(example).toContain('the true answer is that this was an ordinary height');
    // the digest is budgeted like the per-height routes, and the tip is free
    expect(text).toContain('budgeted per client on the height digest (both forms)');
  });

  it('lists the same routine observations, in the same order, as the height digest', () => {
    const guide = agentGuide({ origin: 'https://example.org' });
    const section = (text: string, heading: string) => {
      const from = text.indexOf(`\n## ${heading}\n`);
      expect(from, heading).toBeGreaterThan(0);
      const rest = text.slice(from + 1);
      const end = rest.indexOf('\n## ');
      return (end < 0 ? rest : rest.slice(0, end)).split('\n').filter(l => l.startsWith('- '));
    };
    const ours = section(guide, 'Routine, not a finding');
    const theirs = section(heightDigestText(digestOf(scenario()), { origin: 'https://example.org' }), 'Routine at almost every height: not findings');
    const topics = [/same first transaction/, /different merkle branches/, /[Ee]mpty templates in the first seconds/, /same moment/, /no matching/, /same parent/];
    expect(ours).toHaveLength(topics.length);
    expect(theirs).toHaveLength(topics.length);
    topics.forEach((t, i) => { expect(ours[i], `guide ${i}`).toMatch(t); expect(theirs[i], `digest ${i}`).toMatch(t); });
    // a cause neither measures is called what it is, in both
    expect(ours[2]).toContain('inferred, not measured');
    expect(theirs[2]).toContain('inferred, not measured');
  });

  it('links pages that exist, and says when a picture belongs in an answer', () => {
    const text = agentGuide({ origin: 'https://example.org', tipHeight: 979045 });
    const pages = new Set([...text.matchAll(/https:\/\/example\.org\/(height|forks|timing|sankey)\b/g)].map(m => m[1]));
    expect([...pages].sort()).toEqual(['forks', 'height', 'sankey', 'timing']);
    for (const page of pages) expect(existsSync(fileURLToPath(new URL(`../../app/${page}`, import.meta.url))), `app/${page}`).toBe(true);
    expect(text).toContain('https://example.org/height/979045');
    // the fork card is a real route (app/forks/[height]/opengraph-image/route.ts)
    expect(text).toContain('https://example.org/forks/<height>/opengraph-image');
    expect(existsSync(fileURLToPath(new URL('../../app/forks/[height]/opengraph-image/route.ts', import.meta.url)))).toBe(true);
    expect(text).toContain('Every answer has at least one figure');
    expect(text).not.toContain('Never add one for its own sake');
    // the answer's shape, as a literal template
    expect(text).toContain('## Limits');
    expect(text).toContain('## References');
  });

  it('tells the agent to check its setup once, and gives the human one fixed line for deeper analysis', () => {
    const text = agentGuide({ origin: 'https://example.org/', tipHeight: 979045 });
    const setup = text.slice(text.indexOf('## Your setup: check it first'), text.indexOf('## Rules for every answer'));
    expect(setup).toContain('curl -sI https://example.org/api/blocks?n=1');
    expect(setup).toContain('add example.org under Settings > Capabilities (allowed domains)');
    expect(setup).toContain('Say it once per conversation');
    expect(text.indexOf('## Your setup')).toBeLessThan(text.indexOf('## Rules for every answer'));
  });

  it('names methodology sections that exist', () => {
    const doc = (name: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url)), 'utf8');
    expect(doc('glossary.md')).toContain('template provider');
    const methodology = doc('methodology.md');
    const text = agentGuide({ origin: 'https://example.org' });
    const sections = [...text.matchAll(/[Mm]ethodology, "([^"]+)"/g)].map(m => m[1]);
    expect(new Set(sections)).toEqual(new Set([
      'Clocks', 'Kinds of values', 'Blocks', 'Forks', 'Template providers', 'Pools excluded from the live site',
      'Who a template pays', 'What is recorded', 'Height digest',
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
    expect(text).toContain('Read the tip first and give its height and block hash in your answer: https://example.org/api/blocks?n=1');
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
