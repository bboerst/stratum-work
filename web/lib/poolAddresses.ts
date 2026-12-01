/**
 * Coinbase output labels (#344): the pool a template's outputs pay, from the payout addresses in the pools list
 * (`pools.addresses`, mempool's mining-pools definitions). The server builds the address → pool map once
 * (/api/pool-addresses); the browser fetches it once per page load and looks outputs up in memory.
 *
 * A label says which pool an output *pays* (docs/glossary.md, "pool"), never who built the template: a proxy pool's
 * templates pay another pool. Pure: unit-tested in lib/__tests__/poolAddresses.test.ts.
 */

/** Payout address → pool name. */
export type PoolAddressMap = Readonly<Record<string, string>>;

/**
 * The address → pool map. Pools named in `excluded` (POOL_BLACKLIST, compared case-insensitively) are left out, so
 * their names never label live work; an address listed under an excluded pool is left out even if another pool lists
 * it too. An address two other pools list keeps the first pool's name (the input is in pool id order).
 */
export function buildPoolAddressMap(
  pools: readonly { name: string; addresses: readonly string[] }[],
  excluded: readonly string[],
): Record<string, string> {
  const ex = new Set(excluded.map(n => n.toLowerCase()));
  const dropped = new Set(pools.filter(p => ex.has(p.name.toLowerCase())).flatMap(p => p.addresses));
  const map: Record<string, string> = {};
  for (const p of pools) {
    if (ex.has(p.name.toLowerCase())) continue;
    for (const a of p.addresses) if (!dropped.has(a) && !Object.hasOwn(map, a)) map[a] = p.name;
  }
  return map;
}

/** An address in short form: its first 6 and last 4 characters. */
export const shortAddress = (a: string) => (a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** The pool an address pays, or null when no pool lists it. */
export function poolForAddress(address: string | undefined, map: PoolAddressMap | null): string | null {
  return address && map && Object.hasOwn(map, address) ? map[address] : null;
}

const labelCache = new WeakMap<object, WeakMap<object, string>>();
const NO_MAP = {};

/**
 * The Outputs cell's text: one label per paying output, in output order. A known address shows its pool's name, an
 * unknown one its short address; outputs without an address (OP_RETURN, unparseable scripts) show nothing. A pool
 * paid by several outputs is named once. "N/A" when nothing pays an address.
 * Cached per outputs array (computeCoinbaseOutputs returns the same array for the same coinbase) and map.
 */
export function outputsLabel(
  outputs: readonly { address?: string }[] | null | undefined,
  map: PoolAddressMap | null,
): string {
  if (!outputs || outputs.length === 0) return 'N/A';
  const byMap = labelCache.get(outputs) ?? new WeakMap<object, string>();
  const hit = byMap.get(map ?? NO_MAP);
  if (hit !== undefined) return hit;
  const labels: string[] = [];
  for (const o of outputs) {
    if (!o.address || o.address.includes('nulldata')) continue;
    const label = poolForAddress(o.address, map) ?? shortAddress(o.address);
    if (!labels.includes(label)) labels.push(label);
  }
  const text = labels.length ? labels.join(' | ') : 'N/A';
  byMap.set(map ?? NO_MAP, text);
  labelCache.set(outputs, byMap);
  return text;
}
