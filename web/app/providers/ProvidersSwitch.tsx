"use client";

import dynamic from "next/dynamic";
import Providers from "@/components/Providers";
import { useRedesign } from "@/lib/RedesignContext";
import type { ProvidersRange } from "@/lib/providersPage";

// With ENABLE_REDESIGN on, the redesign's Template providers page (#467). Its code loads only when it renders, so with
// the setting off nothing changes (Providers is today's page).
const RedesignProviders = dynamic(() => import("@/components/redesign/ProvidersPage"));

type Initial = { first: number | null; range: ProvidersRange | null } | null;

export default function ProvidersSwitch({ initial = null }: { initial?: Initial }) {
  const redesign = useRedesign();
  if (redesign) return <RedesignProviders first={initial?.first ?? null} />;
  return (
    <main className="min-h-[calc(100vh-4rem)] w-full">
      <Providers initial={initial} />
    </main>
  );
}
