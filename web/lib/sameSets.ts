/**
 * "Same transactions, right now" on the redesigned Home (#454): the live table's feeds grouped by the exact
 * transaction set of their latest template for the current height. Pure, unit-tested in lib/__tests__/sameSets.test.ts;
 * docs/methodology.md, "Same transactions, right now".
 *
 * It takes what the table already derived (lib/liveTable.ts: feedsBySet over every connection, the colour slots), so
 * a set has the same colour in the table and the card. A feed is a pool's own row; its other connections only add the
 * sets they carry (a pool counts once per set). Feeds with no set at the height: an empty template (coinbase only), or
 * still on the previous height.
 */
import type { SortedRow } from "@/types/tableTypes";
import { setKey } from "./liveTable";

export interface SetGroup {
  key: string;
  feeds: string[];
  /** Merkle branches (the transaction bound). */
  branches: number;
  /** The table's colour slot; undefined: no colour (one feed, or past the six slots). */
  slot: number | undefined;
}

export interface SameSets {
  height: number | null;
  /** Sets two or more feeds carry, most feeds first (then by colour slot, then key: stable while nothing changes). */
  shared: SetGroup[];
  /** Sets only one feed carries, by feed name. */
  solo: SetGroup[];
  /** Feeds whose latest template for the height is empty (no set to compare). */
  empty: string[];
  /** Feeds with no template for the height yet. */
  previous: string[];
  /** Feeds shown (pools' own rows). */
  feeds: number;
}

export function sameSets(
  rows: readonly SortedRow[],
  height: number | null,
  sets: ReadonlyMap<string, readonly string[]>,
  slots: ReadonlyMap<string, number>,
): SameSets {
  const branchesOf = new Map<string, number>();
  for (const r of rows) {
    const k = setKey(r.merkle_branches);
    if (k && r.height === height && !branchesOf.has(k)) branchesOf.set(k, r.merkle_branches.length);
  }
  const inSet = new Set<string>();
  const shared: SetGroup[] = [], solo: SetGroup[] = [];
  for (const [key, feeds] of sets) {
    const g = { key, feeds: [...feeds].sort((a, b) => a.localeCompare(b)), branches: branchesOf.get(key) ?? 0, slot: slots.get(key) };
    for (const f of feeds) inSet.add(f);
    (feeds.length > 1 ? shared : solo).push(g);
  }
  shared.sort((a, b) => b.feeds.length - a.feeds.length || (a.slot ?? 99) - (b.slot ?? 99) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  solo.sort((a, b) => a.feeds[0].localeCompare(b.feeds[0]));
  const empty: string[] = [], previous: string[] = [];
  let feeds = 0;
  for (const r of rows) {
    if (r.connection) continue;
    feeds++;
    if (inSet.has(r.pool_name)) continue;
    if (r.height !== height) previous.push(r.pool_name);
    else if (!setKey(r.merkle_branches)) empty.push(r.pool_name);
  }
  empty.sort((a, b) => a.localeCompare(b));
  previous.sort((a, b) => a.localeCompare(b));
  return { height, shared, solo, empty, previous, feeds };
}
