import type { Metadata } from "next";
import ProvidersView from "@/components/redesign/ProvidersPage";
import { providersIndexMetadata } from "@/lib/providersShare";

export const dynamic = "force-dynamic";

export function generateMetadata(): Promise<Metadata> {
  return providersIndexMetadata();
}

/**
 * /providers: block share per template provider by difficulty epoch, and one epoch's providers (lib/providersPage.ts defaultEpoch).
 */
export default function ProvidersPage() {
  return <ProvidersView />;
}
