/**
 * The tip height the agent guides (/llms.txt, /llms/guide) put in their per-height links: read from the database at
 * most once per TIP_MS per process; null without a database or when the read fails (the guides then say where to get
 * a height).
 */
import { getHighestBlock } from "@/lib/db/blocks";

const TIP_MS = 60_000;
let tip: { at: number; height: number | null } | undefined;

export async function guideTipHeight(): Promise<number | null> {
  if (tip && Date.now() - tip.at < TIP_MS) return tip.height;
  let height: number | null = null;
  try {
    const block = await getHighestBlock();
    if (typeof block?.height === "number") height = block.height;
  } catch (error) {
    console.error("agent guide: reading the tip failed:", error);
  }
  tip = { at: Date.now(), height };
  return height;
}
