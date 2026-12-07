// The link-preview card of a fork short link (app/forks/ogImage.tsx); reads the database at request time, never at
// build. A route handler, not the opengraph-image file convention, so a 404 page lists no image: the page's metadata
// names this URL only for a found episode (lib/forksShare.ts episodeMetadata).
import { episodeImage } from "../../../ogImage";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ height: string; kind: string }> }) {
  const { height, kind } = await params;
  return episodeImage([height, kind]);
}
