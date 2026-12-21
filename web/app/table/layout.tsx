import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Table · stratum.work",
};

export default function TableLayout({ children }: { children: React.ReactNode }) {
  return children;
}
