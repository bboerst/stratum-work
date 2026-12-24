'use client';
/**
 * The address → pool map (/api/pool-addresses, #344), fetched once per page load and shared by every component that
 * labels coinbase outputs. Null until it arrives, or if it can't be read: outputs then show short addresses.
 */
import { useSyncExternalStore } from 'react';
import { fetchWithRetry } from './fetchRetry';
import type { PoolAddressMap, PoolLabel } from './poolAddresses';

export interface PoolAddressesState {
  map: PoolAddressMap | null;
  /** True once the initial /api/pool-addresses request has finished (with data or error), so perf gates never deadlock. */
  settled: boolean;
}

const SERVER_SNAPSHOT: PoolAddressesState = Object.freeze({ map: null, settled: false });

let state: PoolAddressesState = SERVER_SNAPSHOT;
let started = false;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach(l => l());
}

function load() {
  if (started) return;
  started = true;
  fetchWithRetry('/api/pool-addresses')
    .then(r => (r.ok ? r.json() : null))
    .then((m: unknown) => {
      const nextMap = m && typeof m === 'object' && !Array.isArray(m)
        ? Object.freeze(m as Record<string, PoolLabel>)
        : state.map;
      state = Object.freeze({ map: nextMap, settled: true });
      notify();
    })
    .catch(() => {
      state = Object.freeze({ map: state.map, settled: true });
      notify();
    });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  load();
  return () => { listeners.delete(listener); };
}

export function usePoolAddressesState(): PoolAddressesState {
  return useSyncExternalStore(subscribe, () => state, () => SERVER_SNAPSHOT);
}

export function usePoolAddresses(): PoolAddressMap | null {
  return usePoolAddressesState().map;
}
