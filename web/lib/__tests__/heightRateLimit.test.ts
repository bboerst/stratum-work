/**
 * The per-client limit on past heights (lib/heightRateLimit.ts): the bucket, client keys, the off default, and the 429
 * a route returns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  addressOf, clientIpHeader, clientKey, clientOf, heightLimitConfig, HeightLimiter, limitPastHeight, resetHeightLimitForTests, LIVE_ABOVE_TIP,
  RECENT_HEIGHTS,
} from '../heightRateLimit';
import { rateLimitedMessage } from '../rateLimited';

const TIP = 900_000;

describe('heightLimitConfig', () => {
  it('is off unless HEIGHT_RATE_LIMIT is above 0', () => {
    expect(heightLimitConfig({})).toBeNull();
    expect(heightLimitConfig({ HEIGHT_RATE_LIMIT: '' })).toBeNull();
    expect(heightLimitConfig({ HEIGHT_RATE_LIMIT: '0' })).toBeNull();
    expect(heightLimitConfig({ HEIGHT_RATE_LIMIT: 'abc' })).toBeNull();
  });
  it('spreads the limit over the window; burst defaults to the limit', () => {
    expect(heightLimitConfig({ HEIGHT_RATE_LIMIT: '60' })).toEqual({ rate: 0.1, burst: 60 });
    expect(heightLimitConfig({ HEIGHT_RATE_LIMIT: '30', HEIGHT_RATE_LIMIT_WINDOW_S: '60', HEIGHT_RATE_LIMIT_BURST: '10' }))
      .toEqual({ rate: 0.5, burst: 10 });
  });
});

describe('HeightLimiter', () => {
  const t0 = 1_000_000;
  it('allows a burst of past heights, then one per refill', () => {
    const l = new HeightLimiter({ rate: 0.1, burst: 3 });   // one height per 10 s
    for (let h = 1; h <= 3; h++) expect(l.take('a', h, TIP, t0)).toBe(0);
    expect(l.take('a', 4, TIP, t0)).toBe(10);
    expect(l.take('a', 4, TIP, t0 + 5_000)).toBe(5);
    expect(l.take('a', 4, TIP, t0 + 10_000)).toBe(0);
    expect(l.take('a', 5, TIP, t0 + 10_000)).toBeGreaterThan(0);
  });
  it('charges a height once: a page asking several routes, and going back, cost one token', () => {
    const l = new HeightLimiter({ rate: 0.001, burst: 2 });
    expect(l.take('a', 10, TIP, t0)).toBe(0);
    for (let i = 0; i < 5; i++) expect(l.take('a', 10, TIP, t0)).toBe(0);
    expect(l.take('a', 11, TIP, t0)).toBe(0);
    expect(l.take('a', 10, TIP, t0)).toBe(0);
    expect(l.take('a', 12, TIP, t0)).toBeGreaterThan(0);
    // a denied height isn't remembered as paid
    expect(l.take('a', 12, TIP, t0)).toBeGreaterThan(0);
  });
  it('remembers only the last RECENT_HEIGHTS heights', () => {
    const l = new HeightLimiter({ rate: 0.001, burst: RECENT_HEIGHTS + 1 });
    for (let h = 0; h <= RECENT_HEIGHTS; h++) expect(l.take('a', h, TIP, t0)).toBe(0);
    expect(l.take('a', 0, TIP, t0)).toBeGreaterThan(0);          // pushed out, and the bucket is empty
    expect(l.take('a', RECENT_HEIGHTS, TIP, t0)).toBe(0);
  });
  it('leaves the tip and the work above it free, but not heights far above it (other chains)', () => {
    const l = new HeightLimiter({ rate: 0.001, burst: 1 });
    expect(l.take('a', 1, TIP, t0)).toBe(0);
    for (let h = TIP; h <= TIP + LIVE_ABOVE_TIP; h++) expect(l.take('a', h, TIP, t0)).toBe(0);
    expect(l.take('a', TIP + LIVE_ABOVE_TIP + 1, TIP, t0)).toBeGreaterThan(0);
    expect(l.take('a', 6_976_415, TIP, t0)).toBeGreaterThan(0);
    expect(l.take('a', TIP, null, t0)).toBeGreaterThan(0);       // tip unknown: nothing is free
  });
  it('reports a lockout once, until the client is allowed a new height again', () => {
    const l = new HeightLimiter({ rate: 0.1, burst: 1 });
    const lockout = vi.fn();
    expect(l.take('a', 1, TIP, t0, lockout)).toBe(0);
    expect(l.take('a', 2, TIP, t0, lockout)).toBeGreaterThan(0);
    expect(l.take('a', 3, TIP, t0, lockout)).toBeGreaterThan(0);
    expect(lockout).toHaveBeenCalledTimes(1);
    expect(l.take('a', 2, TIP, t0 + 10_000, lockout)).toBe(0);
    expect(l.take('a', 3, TIP, t0 + 10_000, lockout)).toBeGreaterThan(0);
    expect(lockout).toHaveBeenCalledTimes(2);
  });
  it('keeps clients apart', () => {
    const l = new HeightLimiter({ rate: 0.001, burst: 1 });
    expect(l.take('a', 1, TIP, t0)).toBe(0);
    expect(l.take('a', 2, TIP, t0)).toBeGreaterThan(0);
    expect(l.take('b', 2, TIP, t0)).toBe(0);
  });
});

describe('clientKey', () => {
  it('keeps IPv4 as is', () => {
    expect(clientKey(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });
  it('keys IPv6 by its /64', () => {
    const k = '2001:db8:aa:1::/64';
    expect(clientKey('2001:db8:aa:1::1')).toBe(k);
    expect(clientKey('2001:0db8:00aa:0001:ffff:1:2:3')).toBe(k);
    expect(clientKey('2001:DB8:AA:1:abcd::')).toBe(k);
    expect(clientKey('[2001:db8:aa:1::9]')).toBe(k);
    expect(clientKey('2001:db8:aa:1::9%eth0')).toBe(k);
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('2001:db8:aa:2::1')).not.toBe(k);
  });
});

describe('clientOf', () => {
  const req = (h: Record<string, string>) => new Request('http://test/', { headers: h });
  const cf = { CLIENT_IP_HEADER: 'CloudFront-Viewer-Address' };

  it('reads only CF-Connecting-IP by default', () => {
    expect(clientIpHeader({})).toBe('cf-connecting-ip');
    expect(clientIpHeader({ CLIENT_IP_HEADER: ' ' })).toBe('cf-connecting-ip');
    expect(clientOf(req({ 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '10.0.0.1' }), {})).toBe('198.51.100.1');
    expect(clientOf(req({}), {})).toBeNull();
  });

  it('never trusts X-Forwarded-For or X-Real-IP unless configured', () => {
    expect(clientOf(req({ 'x-forwarded-for': '198.51.100.2, 10.0.0.1' }), {})).toBeNull();
    expect(clientOf(req({ 'x-real-ip': '198.51.100.3' }), {})).toBeNull();
    // a forged X-Forwarded-For next to the trusted header changes nothing
    expect(clientOf(req({ 'cloudfront-viewer-address': '198.51.100.4:1234', 'x-forwarded-for': '203.0.113.9' }), cf))
      .toBe('198.51.100.4');
    expect(clientOf(req({ 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '198.51.100.5' }), cf)).toBeNull();
  });

  it('takes the configured header, case-insensitively', () => {
    expect(clientOf(req({ 'x-real-ip': '198.51.100.6' }), { CLIENT_IP_HEADER: 'X-Real-IP' })).toBe('198.51.100.6');
  });

  it('counts the last entry of a list: the one the nearest proxy added', () => {
    expect(clientOf(req({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' }), { CLIENT_IP_HEADER: 'x-forwarded-for' }))
      .toBe('198.51.100.7');
  });

  it('strips the port from CloudFront-Viewer-Address, IPv4 and IPv6, bracketed or not', () => {
    const of = (v: string) => clientOf(req({ 'cloudfront-viewer-address': v }), cf);
    expect(of('198.51.100.10:46532')).toBe('198.51.100.10');
    expect(of('[2001:db8:aa:1::5]:46532')).toBe('2001:db8:aa:1::/64');
    expect(of('2001:db8:aa:1:2:3:4:5:46532')).toBe('2001:db8:aa:1::/64');
    // compressed with a long tail: the port taken as a group would shift the /64 (2001:db8:a:b)
    expect(of('2001:db8::a:b:c:d:e:46532')).toBe('2001:db8:0:a::/64');
    // the same /64 from two ports is one client
    expect(of('2001:db8:aa:1::5:1111')).toBe(of('2001:db8:aa:1::6:2222'));
  });
});

describe('addressOf', () => {
  it('drops a port only where it is unambiguous, or the header always has one', () => {
    expect(addressOf('198.51.100.1')).toBe('198.51.100.1');
    expect(addressOf(' 198.51.100.1:80 ')).toBe('198.51.100.1');
    expect(addressOf('[2001:db8::1]:80')).toBe('2001:db8::1');
    expect(addressOf('[2001:db8::1]')).toBe('2001:db8::1');
    expect(addressOf('2001:db8::1:80')).toBe('2001:db8::1:80'); // could be an address: kept
    expect(addressOf('2001:db8::1:80', true)).toBe('2001:db8::1');
    expect(addressOf('')).toBe('');
  });
});

describe('limitPastHeight', () => {
  beforeEach(() => resetHeightLimitForTests());
  afterEach(() => { vi.unstubAllEnvs(); resetHeightLimitForTests(); });
  const request = (ip = '198.51.100.9') => new Request('http://test/', { headers: { 'cf-connecting-ip': ip } });

  it('does nothing while off: no tip read', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '');
    const readTip = vi.fn(async () => TIP);
    for (let h = 1; h < 100; h++) expect(await limitPastHeight(request(), h, readTip)).toBeNull();
    expect(readTip).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After, no-store and a JSON error once the burst is spent', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '2');
    vi.stubEnv('HEIGHT_RATE_LIMIT_WINDOW_S', '600');
    const readTip = vi.fn(async () => TIP);
    expect(await limitPastHeight(request(), 1, readTip)).toBeNull();
    expect(await limitPastHeight(request(), 2, readTip)).toBeNull();
    const res = (await limitPastHeight(request(), 3, readTip))!;
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('300');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.retry_after_s).toBe(300);
    expect(body.error).toMatch(/try again in 300 s/);
    expect(rateLimitedMessage(res)).toMatch(/try again in 300 s/);
    expect(await limitPastHeight(request('198.51.100.10'), 3, readTip)).toBeNull();
    expect(readTip).toHaveBeenCalledTimes(1);                    // the tip is cached
  });

  it('charges concurrent requests for the same new height once', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    const readTip = async () => TIP;
    const all = await Promise.all([1, 1, 1, 1].map(h => limitPastHeight(request(), h, readTip)));
    expect(all).toEqual([null, null, null, null]);
    expect((await limitPastHeight(request(), 2, readTip))?.status).toBe(429);
  });

  it('leaves a request without a client header unlimited (one shared bucket would refuse everyone), logged once', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readTip = vi.fn(async () => TIP);
    for (let h = 1; h <= 5; h++) expect(await limitPastHeight(new Request('http://test/'), h, readTip)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readTip).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('limits by CLIENT_IP_HEADER when set, ignoring the other headers', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    vi.stubEnv('CLIENT_IP_HEADER', 'CloudFront-Viewer-Address');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readTip = async () => TIP;
    // the same client on a new port with a new forged X-Forwarded-For each time: one bucket
    const viewer = (port: number) => new Request('http://test/', {
      headers: { 'cloudfront-viewer-address': `198.51.100.30:${port}`, 'x-forwarded-for': `203.0.113.${port % 256}` },
    });
    expect(await limitPastHeight(viewer(1001), 1, readTip)).toBeNull();
    expect((await limitPastHeight(viewer(1002), 2, readTip))?.status).toBe(429);
    // only CF-Connecting-IP, which is no longer the trusted header: not limited, and the log names the header
    const old = new Request('http://test/', { headers: { 'cf-connecting-ip': '198.51.100.31' } });
    for (let h = 3; h <= 5; h++) expect(await limitPastHeight(old, h, readTip)).toBeNull();
    expect(warn.mock.calls.some(c => String(c[0]).includes('cloudfront-viewer-address header'))).toBe(true);
    warn.mockRestore();
  });

  it('logs the client once when it is first refused', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readTip = async () => TIP;
    await limitPastHeight(request('203.0.113.5'), 1, readTip);
    await limitPastHeight(request('203.0.113.5'), 2, readTip);
    await limitPastHeight(request('203.0.113.5'), 3, readTip);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('client 203.0.113.5 refused at height 2');
    warn.mockRestore();
  });

  it('a tip read that fails leaves the limit on', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    const readTip = async () => { throw new Error('db down'); };
    expect(await limitPastHeight(request(), TIP, readTip)).toBeNull();
    expect((await limitPastHeight(request(), TIP + 1, readTip))?.status).toBe(429);
  });
});

describe('routes', () => {
  beforeEach(() => { vi.resetModules(); resetHeightLimitForTests(); });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('../db/blocks');
    vi.doUnmock('../db/mining-notify');
    vi.doUnmock('../db/block-template-matches');
    resetHeightLimitForTests();
  });
  const get = (path: string) => new NextRequest(`http://test${path}`, { headers: { 'cf-connecting-ip': '198.51.100.20' } });

  it('/api/mining-notify: past heights limited, the live height not; one height page charges once', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    const read = vi.fn(async () => []);
    vi.doMock('../db/mining-notify', () => ({ getMiningNotifyByHeight: read }));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: vi.fn(async () => ({ height: TIP })) }));
    const { GET } = await import('../../app/api/mining-notify/route');
    expect((await GET(get('/api/mining-notify?height=100'))).status).toBe(200);
    expect((await GET(get('/api/mining-notify?height=100&connections=all'))).status).toBe(200);
    expect((await GET(get(`/api/mining-notify?height=${TIP + 1}`))).status).toBe(200);
    const res = await GET(get('/api/mining-notify?height=101'));
    expect(res.status).toBe(429);
    expect(read).toHaveBeenCalledTimes(3);                       // the limited request read nothing
  });

  it('/api/block-template-matches shares the budget with the other routes', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '1');
    vi.doMock('../db/mining-notify', () => ({ getMiningNotifyByHeight: vi.fn(async () => []) }));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: vi.fn(async () => ({ height: TIP })) }));
    vi.doMock('../db/block-template-matches', () => ({
      getMatchBlocks: vi.fn(async () => []), getMatchRows: vi.fn(async () => []),
      getStaleMatchBlocks: vi.fn(async () => []), getStaleMatchRows: vi.fn(async () => []),
      getFirstLatencies: vi.fn(async () => []),
    }));
    const notify = (await import('../../app/api/mining-notify/route')).GET;
    const matches = (await import('../../app/api/block-template-matches/route')).GET;
    expect((await notify(get('/api/mining-notify?height=200'))).status).toBe(200);
    expect((await matches(get('/api/block-template-matches?height=200'))).status).toBe(200);
    const res = await matches(get('/api/block-template-matches?height=201'));
    expect(res.status).toBe(429);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
