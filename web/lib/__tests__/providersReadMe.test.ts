import { afterEach, describe, expect, it, vi } from 'vitest';
import { providersReadMe, requestOrigin } from '../providersReadMe';

const req = (headers: Record<string, string> = {}) => new Request('http://localhost:3000/api/template-providers', { headers });

describe('read_me links: the site origin, never the pod\'s own localhost', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('takes the forwarded host and protocol the request came in on', () => {
    expect(requestOrigin(req({ 'x-forwarded-host': 'stratum.work', 'x-forwarded-proto': 'https' }))).toBe('https://stratum.work');
    expect(requestOrigin(req({ 'x-forwarded-host': 'dev.stratum.work, proxy', 'x-forwarded-proto': 'https,http' }))).toBe('https://dev.stratum.work');
    expect(requestOrigin(req({ host: 'stratum.work' }))).toBe('http://stratum.work');
  });

  it('SITE_URL wins; the request URL only without any host header', () => {
    vi.stubEnv('SITE_URL', 'https://example.org/x');
    expect(requestOrigin(req({ 'x-forwarded-host': 'stratum.work' }))).toBe('https://example.org');
    vi.stubEnv('SITE_URL', '');
    expect(requestOrigin(new Request('http://localhost:3000/a'))).toBe('http://localhost:3000');
  });

  it('every link in read_me uses that origin', () => {
    const text = providersReadMe(req({ 'x-forwarded-host': 'stratum.work', 'x-forwarded-proto': 'https' })).join(' ');
    expect(text).toContain('https://stratum.work/llms/providers');
    expect(text).not.toContain('localhost');
  });
});
