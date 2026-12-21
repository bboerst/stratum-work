import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Timing · stratum.work",
};

export default function TimingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
