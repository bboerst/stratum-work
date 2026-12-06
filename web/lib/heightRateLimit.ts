/**
 * Per-client limit on reading past heights' templates (/api/mining-notify, /api/analysis-data, /api/block-pool-first-seen,
 * /api/block-template-matches, /api/height-digest, /llms/height/<h>): browsing history by hand never notices it, walking the whole history from one client
 * takes weeks instead of hours.
 *
 * A token bucket per client: HEIGHT_RATE_LIMIT heights per HEIGHT_RATE_LIMIT_WINDOW_S seconds (default 600), up to
 * HEIGHT_RATE_LIMIT_BURST at once (default HEIGHT_RATE_LIMIT). A token pays for a height, not a request: a height page
 * asks three or four routes about the same height, and each client's recent heights are free to ask again. The tip and
 * the two heights above it (the work being handed out now) are free. Off unless HEIGHT_RATE_LIMIT is set above 0.
 *
 * The client is CF-Connecting-IP (behind Cloudflare), else the first X-Forwarded-For entry, else X-Real-IP; IPv6
 * addresses count per /64 (one connection's prefix). These headers are only trustworthy when every request reaches
 * the app through the proxy that sets them. A request with none of them isn't limited (logged once per process): a
 * missing header would otherwise put every visitor in one bucket. A client's first refusal of a lockout is logged. State is in memory, per process: N replicas allow N times the limit.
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

/** The client a request comes from (see the header order above); null when none is set. */
export function clientOf(request: Request): string | null {
  const h = request.headers;
  const ip = h.get("cf-connecting-ip") || h.get("x-forwarded-for")?.split(",")[0] || h.get("x-real-ip") || "";
  return ip.trim() ? clientKey(ip) : null;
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
      console.warn("[height-limit] a request without CF-Connecting-IP, X-Forwarded-For or X-Real-IP: not limited");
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
