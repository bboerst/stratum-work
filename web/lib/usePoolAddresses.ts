'use client';
/**
 * The address → pool map (/api/pool-addresses, #344), fetched once per page load and shared by every component that
 * labels coinbase outputs. Null until it arrives, or if it can't be read: outputs then show short addresses.
 */
import { useSyncExternalStore } from 'react';
import { fetchWithRetry } from './fetchRetry';
import type { PoolAddressMap, PoolLabel } from './poolAddresses';

let map: PoolAddressMap | null = null;
let started = false;
const listeners = new Set<() => void>();

function load() {
  if (started) return;
  started = true;
  fetchWithRetry('/api/pool-addresses')
    .then(r => (r.ok ? r.json() : null))
    .then((m: unknown) => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) return;
      map = Object.freeze(m as Record<string, PoolLabel>);
      listeners.forEach(l => l());
    })
    .catch(() => {});
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  load();
  return () => { listeners.delete(listener); };
}

export function usePoolAddresses(): PoolAddressMap | null {
  return useSyncExternalStore(subscribe, () => map, () => null);
}
