// The Forks page's link-preview card (app/forks/ogImage.tsx); reads the database at request time, never at build. A
// route handler, not the opengraph-image file convention: that one would add its tags to every page below /forks, the
// 404s included, on the server's own address. The pages name it in their metadata (lib/forksShare.ts).
import { forksImage } from "../ogImage";

export const dynamic = "force-dynamic";

export function GET() {
  return forksImage();
}
