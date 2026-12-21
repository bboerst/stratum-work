/**
 * Per-client limit on reading past heights' templates (/api/mining-notify, /api/analysis-data, /api/block-pool-first-seen,
 * /api/block-template-matches, /api/block-coinbase, /api/height-digest, /llms/height/<h>): browsing history by hand never notices it, walking the whole history from one client
 * takes weeks instead of hours.
 *
 * A token bucket per client: HEIGHT_RATE_LIMIT heights per HEIGHT_RATE_LIMIT_WINDOW_S seconds (default 600), up to
 * HEIGHT_RATE_LIMIT_BURST at once (default HEIGHT_RATE_LIMIT). A token pays for a height, not a request: a height page
 * asks three or four routes about the same height, and each client's recent heights are free to ask again. The tip and
 * the two heights above it (the work being handed out now) are free. Off unless HEIGHT_RATE_LIMIT is set above 0.
 *
 * The client is the address in one request header, CLIENT_IP_HEADER (default CF-Connecting-IP), set by the proxy or
 * CDN in front of the app; IPv6 addresses count per /64 (one connection's prefix). No other header is consulted: a
 * client can send any X-Forwarded-For it likes, and proxies append to it. The header is only trustworthy when every
 * request reaches the app through the proxy that sets it. Its value is one address, optionally with a port
 * (`198.51.100.10:46532`, `[2001:db8::1]:46532`); CloudFront-Viewer-Address always carries a port, also after an
 * unbracketed IPv6 address. A list (`a, b`) counts its last entry, the one the nearest proxy added. A request without
 * the header isn't limited (logged once per process): a missing header would otherwise put every visitor in one
 * bucket. A client's first refusal of a lockout is logged. State is in memory, per process: N replicas allow N times
 * the limit.
 * Clients are held in an LRU (CLIENTS), so memory stays bounded.
 */
import { LRUCache } from "lru-cache";
import { NextResponse } from "next/server";

export interface HeightLimitConfig {
  /** tokens added per second */
  rate: number;
  /** bucket size */
  burst: number;
}

/** The configuration from the environment, or null when the limit is off (the default). Read per call: tests set it. */
export function heightLimitConfig(env: Record<string, string | undefined> = process.env): HeightLimitConfig | null {
  const limit = Number(env.HEIGHT_RATE_LIMIT ?? 0);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const window = Number(env.HEIGHT_RATE_LIMIT_WINDOW_S ?? 600);
  const burst = Number(env.HEIGHT_RATE_LIMIT_BURST ?? limit);
  return {
    rate: limit / (Number.isFinite(window) && window > 0 ? window : 600),
    burst: Number.isFinite(burst) && burst >= 1 ? Math.floor(burst) : Math.max(1, Math.floor(limit)),
  };
}

/** Heights above the tip that are free: the work being handed out now (tip + 1), with room for a stale tip. */
export const LIVE_ABOVE_TIP = 2;
/** Clients remembered (least recently seen dropped first). */
export const CLIENTS = 20_000;
/** Recent heights remembered per client, free to ask again. */
export const RECENT_HEIGHTS = 32;

interface Bucket { tokens: number; at: number; recent: number[]; refused: boolean }

export class HeightLimiter {
  private clients = new LRUCache<string, Bucket>({ max: CLIENTS });
  constructor(private config: HeightLimitConfig) {}

  /**
   * Charge `client` for `height` (tip: our best block's height, null if unknown). Synchronous: concurrent requests for
   * the same new height can't both pay. Returns 0 if allowed, else the seconds until a token is back. `onLockout` is
   * called on a client's first refusal since it was last allowed a new height.
   */
  take(client: string, height: number, tip: number | null, now: number, onLockout?: () => void): number {
    if (tip !== null && height >= tip && height <= tip + LIVE_ABOVE_TIP) return 0;
    const { rate, burst } = this.config;
    let b = this.clients.get(client);
    if (!b) {
      b = { tokens: burst, at: now, recent: [], refused: false };
      this.clients.set(client, b);
    }
    if (b.recent.includes(height)) return 0;
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * rate);
    b.at = now;
    if (b.tokens < 1) {
      if (!b.refused) { b.refused = true; onLockout?.(); }
      return Math.max(1, Math.ceil((1 - b.tokens) / rate));
    }
    b.refused = false;
    b.tokens -= 1;
    b.recent.push(height);
    if (b.recent.length > RECENT_HEIGHTS) b.recent.shift();
    return 0;
  }
}

/** An IPv6 address's first four groups (its /64), lowercase; IPv4 (also IPv4-mapped IPv6) as is. */
export function clientKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  if (a.startsWith("[")) a = a.slice(1, a.indexOf("]") > 0 ? a.indexOf("]") : undefined);
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  if (!a.includes(":")) return a;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1];
  const [head, tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map(g => (g.replace(/^0+/, "") || "0")).join(":") + "::/64";
}

/** The header that carries the client's address when CLIENT_IP_HEADER isn't set. */
export const DEFAULT_CLIENT_IP_HEADER = "cf-connecting-ip";
/** Headers whose value is always `address:port`, also for an unbracketed IPv6 address. */
const HEADERS_WITH_PORT = new Set(["cloudfront-viewer-address"]);

/** The trusted client-address header (lowercase), from CLIENT_IP_HEADER. Read per call: tests set it. */
export function clientIpHeader(env: Record<string, string | undefined> = process.env): string {
  return env.CLIENT_IP_HEADER?.trim().toLowerCase() || DEFAULT_CLIENT_IP_HEADER;
}

/**
 * The address in a header value, without a port: `[v6]:port` and `v4:port` lose the port, a bare address stays as is.
 * An unbracketed IPv6 address can't be told apart from one with a port appended, so its last group is only dropped
 * when the header always carries a port (`withPort`).
 */
export function addressOf(value: string, withPort = false): string {
  const v = value.trim();
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    return end > 0 ? v.slice(1, end) : v.slice(1);
  }
  const colons = v.split(":").length - 1;
  if (colons === 1 || (colons > 1 && withPort)) return v.slice(0, v.lastIndexOf(":"));
  return v;
}

/** The client a request comes from (the trusted header's address, see above); null when the header isn't set. */
export function clientOf(request: Request, env: Record<string, string | undefined> = process.env): string | null {
  const name = clientIpHeader(env);
  const value = request.headers.get(name)?.split(",").pop() ?? "";
  const ip = addressOf(value, HEADERS_WITH_PORT.has(name));
  return ip ? clientKey(ip) : null;
}

const TIP_MS = 10_000;
const store = globalThis as {
  __heightLimiter?: { key: string; limiter: HeightLimiter };
  __heightLimitTip?: { at: number; promise: Promise<number | null> };
  __heightLimitNoClientLogged?: boolean;
};

function limiterFor(config: HeightLimitConfig): HeightLimiter {
  const key = `${config.rate}/${config.burst}`;
  if (store.__heightLimiter?.key !== key) store.__heightLimiter = { key, limiter: new HeightLimiter(config) };
  return store.__heightLimiter.limiter;
}

/** Tests: forget every client and the cached tip. */
export function resetHeightLimitForTests(): void {
  delete store.__heightLimiter;
  delete store.__heightLimitTip;
  delete store.__heightLimitNoClientLogged;
}

/** The tip, read at most once per TIP_MS; null if it can't be read (then no height is free, and the limit still applies). */
function cachedTip(readTip: () => Promise<number | null>, now: number): Promise<number | null> {
  const t = store.__heightLimitTip;
  if (t && now - t.at < TIP_MS) return t.promise;
  const promise = readTip().catch(() => null);
  store.__heightLimitTip = { at: now, promise };
  return promise;
}

/**
 * For a route: null to go ahead, or the 429 to return. Does nothing (no header, no tip read) while the limit is off.
 * `height` must be the validated height the route is about to read.
 */
export async function limitPastHeight(
  request: Request, height: number, readTip: () => Promise<number | null>,
): Promise<NextResponse | null> {
  const config = heightLimitConfig();
  if (!config) return null;
  const client = clientOf(request);
  if (client === null) {
    if (!store.__heightLimitNoClientLogged) {
      store.__heightLimitNoClientLogged = true;
      console.warn(`[height-limit] a request without the ${clientIpHeader()} header (CLIENT_IP_HEADER): not limited`);
    }
    return null;
  }
  const tip = await cachedTip(readTip, Date.now());
  const wait = limiterFor(config).take(client, height, tip, Date.now(),
    () => console.warn(`[height-limit] client ${client} refused at height ${height} (tip ${tip ?? "unknown"})`));
  if (wait === 0) return null;
  return NextResponse.json(
    { error: `Too many past heights from this client; try again in ${wait} s.`, retry_after_s: wait },
    { status: 429, headers: { "Retry-After": String(wait), "Cache-Control": "no-store" } },
  );
}
