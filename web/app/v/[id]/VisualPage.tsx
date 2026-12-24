"use client";

import { lazy, Suspense, type ComponentType } from "react";
import { visualLoaders } from "@/visuals/registry";
import { VisualFrame } from "@/visuals/framework/VisualFrame";
import { PerfPendingGate } from "@/lib/perfReady";

// Each visual's code is its own chunk, loaded when its page opens (#338): the navigation on every page imports only
// the visuals' metadata. One lazy component per visual, created once at module load.
const frames: Record<string, ComponentType> = Object.fromEntries(
  Object.entries(visualLoaders).map(([id, load]) => [
    id,
    lazy(async () => {
      const { default: visual } = await load();
      return { default: () => <VisualFrame visual={visual} standalone /> };
    }),
  ]),
);

export default function VisualPage({ id }: { id: string }) {
  const Frame = frames[id];
  if (!Frame) return null; // the server page already returned 404 for unknown ids
  return (
    <main className="flex min-h-screen flex-col items-center p-4 md:p-8">
      <div className="w-full max-w-7xl">
        {/* Suspense covers loading the visual's chunk and useSearchParams (settings in the URL) */}
        <Suspense fallback={<PerfPendingGate name="visual-chunk" />}>
          <Frame />
        </Suspense>
      </div>
    </main>
  );
}
