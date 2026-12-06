import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Providers from "@/components/Providers";
import { siteOrigin } from "@/lib/forksShare";
import { epochMetadata, resolveEpochCached } from "@/lib/providersShare";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ height: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { height } = await params;
  return epochMetadata(await resolveEpochCached(height), await siteOrigin());
}

/**
 * /providers/<height>: the page with that height's difficulty epoch selected (lib/providersPage.ts). Not a height, or
 * an epoch that isn't counted, is a 404; with nothing to read on the server (historical data off, a failed read) the
 * page opens on the epoch and asks the API.
 */
export default async function ProvidersEpochPage({ params }: Props) {
  const { height } = await params;
  const r = await resolveEpochCached(height);
  if (r.status === "invalid" || r.status === "none") notFound();
  return (
    <main className="min-h-[calc(100vh-4rem)] w-full">
      <Providers initial={r.status === "found" ? { first: r.column.first, range: r.range } : { first: r.first, range: null }} />
    </main>
  );
}
