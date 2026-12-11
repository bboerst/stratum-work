"use client";

import dynamic from "next/dynamic";
import Forks from "@/components/Forks";
import { useRedesign } from "@/lib/RedesignContext";

// With ENABLE_REDESIGN on, the redesign's Forks page (#462). Its code loads only when it renders, so with the setting
// off nothing changes (Forks is today's page).
const RedesignForks = dynamic(() => import("@/components/redesign/ForksPage"));

type Initial = { range: "6e" | "26e" | "all"; parent: string } | null;

export default function ForksSwitch({ initial = null }: { initial?: Initial }) {
  const redesign = useRedesign();
  if (redesign) return <RedesignForks initial={initial} />;
  return (
    <main className="min-h-[calc(100vh-4rem)] w-full">
      <Forks initial={initial} />
    </main>
  );
}
