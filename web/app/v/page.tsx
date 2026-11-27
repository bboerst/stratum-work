import type { Metadata } from "next";
import { VisualsIndex } from "@/components/VisualsIndex";

// Every visual on one page (#338).
export const metadata: Metadata = {
  title: "Visuals · stratum.work",
  description: "Every visual on stratum.work, by category.",
};

export default function Page() {
  return (
    <main className="px-4 pb-6 pt-2">
      <VisualsIndex />
    </main>
  );
}
