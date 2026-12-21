import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Sankey · stratum.work",
};

export default function SankeyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
