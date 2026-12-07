import type { Metadata } from "next";
import Providers from "@/components/Providers";
import { PROVIDER_RANGES } from "@/lib/providersPage";
import { providersIndexMetadata } from "@/lib/providersShare";

export const dynamic = "force-dynamic";

export function generateMetadata(): Promise<Metadata> {
  return providersIndexMetadata();
}

/**
 * /providers: block share per template provider by difficulty epoch, and one epoch's providers (lib/providersPage.ts defaultEpoch).
 * ?range=6e|26e|all picks how many epochs the chart shows (lib/providersPage.ts).
 */
export default async function ProvidersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const asked = (await searchParams).range;
  const range = PROVIDER_RANGES.find(r => r === asked) ?? null;
  return (
    <main className="min-h-[calc(100vh-4rem)] w-full">
      <Providers initial={range ? { first: null, range } : null} />
    </main>
  );
}
