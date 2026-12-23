/**
 * One block-arrival rule shared across the site (docs/methodology.md, "Blocks"):
 *   - seen_via === 'zmq': observed ZMQ announcement at our node (from 18 November 2026).
 *   - seen_via === null with seen_ms !== null: pre-18 November 2026 live arrival, stamped when the block was
 *     processed and saved (~1 s after arrival).
 *   - seen_via === 'reconcile' or seen_ms === null: not a live arrival (found later by best-chain reconciliation,
 *     or never seen live) -> null.
 *
 * Client-safe so server modules (heightDigest, heightDigestText) and browser components (blockPage, BlockPage)
 * apply the exact same check.
 */
export function blockArrivalMs(
  b: { seen_ms: number | string | null; seen_via?: string | null } | null | undefined,
): number | null {
  if (!b || b.seen_ms === null || b.seen_via === 'reconcile') return null;
  const ms = Number(b.seen_ms);
  return Number.isFinite(ms) ? ms : null;
}
