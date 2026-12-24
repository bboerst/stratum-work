"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Page-ready signal for the client perf harness (`web/perf/run.ts`, #362).
 *
 * Pages and data providers register named readiness gates via `usePerfGate` / `usePerfGateHandle`.
 * When at least one page gate is mounted and every registered gate is `true`, the registry waits two
 * animation frames (so the browser commits layout and paints the drawn DOM/canvas/SVG) and then sets:
 *   - `document.documentElement.dataset.perfReady = "true"`
 *   - `window.__perf.ready = performance.now()` (only when the harness injected `window.__perf`)
 *
 * All state lives outside React so registering or settling gates triggers zero extra re-renders in production.
 */

export interface PerfWindow {
  lt: [number, number][];
  frames: number;
  ready: number | null;
  pending: string[];
}

interface GateEntry {
  name: string;
  ready: boolean;
  page: boolean;
}

export interface PerfReadyEnv {
  now: () => number;
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
  writeState: (readyAt: number | null, pending: string[]) => void;
}

function browserEnv(): PerfReadyEnv {
  return {
    now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
    requestFrame: (cb) =>
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(cb)
        : (setTimeout(cb, 0) as unknown as number),
    cancelFrame: (id) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
      else clearTimeout(id);
    },
    writeState: (readyAt, pending) => {
      if (typeof document !== "undefined" && document.documentElement) {
        document.documentElement.dataset.perfReady = readyAt !== null ? "true" : "pending";
      }
      if (typeof window !== "undefined") {
        const perf = (window as unknown as { __perf?: PerfWindow }).__perf;
        if (perf && typeof perf === "object") {
          perf.ready = readyAt;
          perf.pending = pending;
        }
      }
    },
  };
}

export class PerfReadyRegistry {
  private readonly gates = new Map<symbol, GateEntry>();
  private readonly env: PerfReadyEnv;
  private generation = 0;
  private frameId: number | null = null;
  private readyAt: number | null = null;

  constructor(env: PerfReadyEnv = browserEnv()) {
    this.env = env;
  }

  /** Gate names currently blocking readiness (sorted, deduplicated). Includes "page" when no page gate is mounted. */
  pendingNames(): string[] {
    let hasPage = false;
    const pending = new Set<string>();
    for (const g of this.gates.values()) {
      if (g.page) hasPage = true;
      if (!g.ready) pending.add(g.name);
    }
    if (!hasPage) pending.add("page");
    return [...pending].sort();
  }

  /** Timestamp (ms) when the page became ready, or null while pending. */
  getReadyAt(): number | null {
    return this.readyAt;
  }

  set(id: symbol, name: string, ready: boolean, page = false): void {
    const prev = this.gates.get(id);
    if (prev && prev.name === name && prev.ready === ready && prev.page === page) return;
    this.gates.set(id, { name, ready, page });
    this.reconcile();
  }

  delete(id: symbol): void {
    if (!this.gates.delete(id)) return;
    this.reconcile();
  }

  private cancelPendingFrame(): void {
    if (this.frameId !== null) {
      this.env.cancelFrame(this.frameId);
      this.frameId = null;
    }
  }

  private reconcile(): void {
    const pending = this.pendingNames();
    if (pending.length > 0) {
      this.generation++;
      this.cancelPendingFrame();
      this.readyAt = null;
      this.env.writeState(null, pending);
      return;
    }

    // Already settled and still all ready: keep the original readyAt timestamp.
    if (this.readyAt !== null) return;

    // Schedule two animation frames so layout and paint of the newly ready commit finish before signalling.
    this.generation++;
    const gen = this.generation;
    this.cancelPendingFrame();
    this.env.writeState(null, []);
    this.frameId = this.env.requestFrame(() => {
      if (this.generation !== gen) return;
      this.frameId = this.env.requestFrame(() => {
        if (this.generation !== gen) return;
        this.frameId = null;
        if (this.pendingNames().length > 0) return;
        this.readyAt = this.env.now();
        this.env.writeState(this.readyAt, []);
      });
    });
  }
}

const defaultRegistry = new PerfReadyRegistry();

/**
 * Register a declarative readiness gate. Pass `{ page: true }` on each route's root page component so global
 * providers cannot mark the document ready before the page itself mounts.
 */
export function usePerfGate(name: string, ready: boolean, { page = false }: { page?: boolean } = {}): void {
  const idRef = useRef<symbol | null>(null);
  useEffect(() => {
    const id = (idRef.current ??= Symbol(name));
    defaultRegistry.set(id, name, ready, page);
  }, [name, ready, page]);

  useEffect(() => () => {
    if (idRef.current !== null) {
      defaultRegistry.delete(idRef.current);
      idRef.current = null;
    }
  }, []);
}

/**
 * Imperative readiness gate for canvas/SVG components that draw inside an effect or timer
 * (e.g. RealtimeChart, SankeyDiagram), so they can mark ready right after drawing without an extra React render.
 */
export function usePerfGateHandle(name: string, { page = false }: { page?: boolean } = {}): (ready: boolean) => void {
  const idRef = useRef<symbol | null>(null);
  useEffect(() => {
    const id = (idRef.current ??= Symbol(name));
    defaultRegistry.set(id, name, false, page);
    return () => {
      defaultRegistry.delete(id);
      idRef.current = null;
    };
  }, [name, page]);

  return useCallback(
    (ready: boolean) => {
      const id = idRef.current;
      if (id !== null) defaultRegistry.set(id, name, ready, page);
    },
    [name, page],
  );
}

/** Suspense fallback that keeps a named gate pending while a lazy chunk loads. */
export function PerfPendingGate({ name }: { name: string }): null {
  usePerfGate(name, false);
  return null;
}
