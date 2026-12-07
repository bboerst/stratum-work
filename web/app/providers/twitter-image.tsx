// The link-preview card (app/providers/ogImage.tsx); reads the database at request time, never at build.
import { providersImage } from "./ogImage";

export const dynamic = "force-dynamic";
export const alt = "Template providers on stratum.work: blocks per provider and the feeds each serves";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return providersImage();
}
