// The link-preview card (app/providers/ogImage.tsx); reads the database at request time, never at build.
import { epochImage } from "../ogImage";

export const dynamic = "force-dynamic";
export const alt = "One difficulty epoch's template providers on stratum.work";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function Image({ params }: { params: Promise<{ height: string }> }) {
  const { height } = await params;
  return epochImage(height);
}
