/**
 * The message for a 429 from the past-height routes (lib/heightRateLimit.ts), or null for any other response. Kept
 * apart from the limiter so browser code doesn't import server modules.
 */
export function rateLimitedMessage(res: Response): string | null {
  if (res.status !== 429) return null;
  const s = Number(res.headers.get("retry-after"));
  return `Too many past heights from this browser; try again in ${Number.isFinite(s) && s > 0 ? `${s} s` : "a minute"}.`;
}
