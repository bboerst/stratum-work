// The link-preview card of one epoch (app/providers/ogImage.tsx); reads the database at request time, never at build.
// A route handler, not the opengraph-image file convention, so a 404 page lists no image: the page's metadata names
// this URL only for a counted epoch (lib/providersShare.ts epochMetadata).
import { epochImage } from "../../ogImage";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ height: string }> }) {
  const { height } = await params;
  return epochImage(height);
}
