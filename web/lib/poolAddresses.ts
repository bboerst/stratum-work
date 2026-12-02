/**
 * Coinbase output labels (#344): the pool a template's outputs pay. Two sources:
 *   listed   the payout addresses in the pools list (`pools.addresses`, mempool's mining-pools definitions);
 *   learned  an address recent blocks pay, when every one of them names the same pool and at least LEARN_MIN_BLOCKS
 *            of them were named by their coinbase tag (learnPoolAddresses). Most pools are named by their tag, not a
 *            listed address; this is how their payout addresses get a name. A listed address is never re-learned.
 *            Blocks named by a listed address teach nothing: a pool that pays its miners in the coinbase (OCEAN) would
 *            otherwise lend its name to every miner it pays. They can still rule an address out.
 * The server builds the address → pool map once (/api/pool-addresses); the browser fetches it once per page load and
 * looks outputs up in memory.
 *
 * A label says which pool an output *pays* (docs/glossary.md, "pool"), never who built the template: a proxy pool's
 * templates pay another pool. Pure: unit-tested in lib/__tests__/poolAddresses.test.ts.
 */

/** An address's pool; `blocks` only when learned: how many recent blocks paid it, all naming that pool. */
export interface PoolLabel { pool: string; blocks?: number }
/** Payout address → its pool. */
export type PoolAddressMap = Readonly<Record<string, PoolLabel>>;

/** How many blocks back from the tip addresses are learned from (two difficulty epochs). */
export const LEARN_WINDOW_BLOCKS = 4032;
/** The fewest tag-named blocks that must pay an address, every block paying it naming one pool, for it to be learned. */
export const LEARN_MIN_BLOCKS = 3;

/**
 * The address → pool map. Pools named in `excluded` (POOL_BLACKLIST, compared case-insensitively) are left out, so
 * their names never label live work; an address listed under an excluded pool is left out even if another pool lists
 * it too. An address two other pools list keeps the first pool's name (the input is in pool id order).
 */
export function buildPoolAddressMap(
  pools: readonly { name: string; addresses: readonly string[] }[],
  excluded: readonly string[],
): Record<string, PoolLabel> {
  const ex = new Set(excluded.map(n => n.toLowerCase()));
  const dropped = new Set(pools.filter(p => ex.has(p.name.toLowerCase())).flatMap(p => p.addresses));
  const map: Record<string, PoolLabel> = {};
  for (const p of pools) {
    if (ex.has(p.name.toLowerCase())) continue;
    for (const a of p.addresses) if (!dropped.has(a) && !Object.hasOwn(map, a)) map[a] = { pool: p.name };
  }
  return map;
}

/**
 * Adds learned addresses to `listed` (a map from buildPoolAddressMap, returned extended). An address not already in
 * it is learned when every block paying it names the same pool and at least `min` of them were named by their coinbase
 * tag (`tagged`; `blocks` in the label counts those). A block naming no pool
 * (null), or another pool, rules the address out: an address two pools' blocks pay (a shared custodian, a proxy pool)
 * stays unnamed. Excluded pools never label anything, and an address any of their blocks pays is never learned.
 */
export function learnPoolAddresses(
  listed: Record<string, PoolLabel>,
  blocks: readonly { pool: string | null; tagged: boolean; addresses: readonly string[] }[],
  excluded: readonly string[],
  min = LEARN_MIN_BLOCKS,
): Record<string, PoolLabel> {
  const ex = new Set(excluded.map(n => n.toLowerCase()));
  const seen = new Map<string, { pool: string | null; blocks: number }>();
  for (const b of blocks) {
    const pool = b.pool !== null && ex.has(b.pool.toLowerCase()) ? null : b.pool;   // an excluded pool's block: ruled out
    for (const a of new Set(b.addresses)) {
      if (Object.hasOwn(listed, a)) continue;
      const s = seen.get(a);
      const n = b.tagged ? 1 : 0;
      if (!s) seen.set(a, { pool, blocks: n });
      else if (s.pool !== pool) s.pool = null;
      else s.blocks += n;
    }
  }
  const map = { ...listed };
  for (const [a, s] of seen) {
    if (s.pool !== null && s.blocks >= min && !ex.has(s.pool.toLowerCase())) map[a] = { pool: s.pool, blocks: s.blocks };
  }
  return map;
}

/** The tooltip's pool line: the name, and for a learned address how many blocks taught it. */
export const poolLine = (l: PoolLabel | null) => (!l ? null : l.blocks ? `${l.pool} (learned from ${l.blocks} blocks)` : l.pool);

/** An address in short form: its first 6 and last 4 characters. */
export const shortAddress = (a: string) => (a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** The pool an address pays, or null when it has none. */
export function poolForAddress(address: string | undefined, map: PoolAddressMap | null): PoolLabel | null {
  return address && map && Object.hasOwn(map, address) ? map[address] : null;
}

/**
 * The Outputs cell's text: one label per paying output, in output order. A known address shows its pool's name, an
 * unknown one its short address; outputs without an address (OP_RETURN, unparseable scripts) show nothing. A pool
 * paid by several outputs is named once. "N/A" when nothing pays an address. Not cached: a few lookups, run only when
 * a row renders (rows are memoized).
 */
export function outputsLabel(
  outputs: readonly { address?: string }[] | null | undefined,
  map: PoolAddressMap | null,
): string {
  if (!outputs || outputs.length === 0) return 'N/A';
  const labels: string[] = [];
  for (const o of outputs) {
    if (!o.address || o.address.includes('nulldata')) continue;
    const label = poolForAddress(o.address, map)?.pool ?? shortAddress(o.address);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.length ? labels.join(' | ') : 'N/A';
}
