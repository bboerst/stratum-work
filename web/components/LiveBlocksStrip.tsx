"use client";
import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import BlocksStrip from "./BlocksStrip";
import { useBlocks } from "@/lib/BlocksContext";
import { useRedesign } from "@/lib/RedesignContext";

// With ENABLE_REDESIGN on: the redesign's chain, as on Home and /table (latest changes in front of the tall cubes, #478),
// loaded only where it renders.
const RedesignChain = dynamic(() => import("./redesign/home/TableChain"));

/**
 * The Table's block strip on a live view that has no past heights of its own (Timing, Sankey) (#389): the height being
 * mined, then recent blocks. It reads the same shared stream and block list as the Table, so it opens no connection.
 * The live view is the being-mined tile, so clicking it does nothing; a past block opens its height page (/height/N),
 * whose table and panels show that height.
 */
export default function LiveBlocksStrip() {
  const router = useRouter();
  const redesign = useRedesign();
  const { resetBlocksState } = useBlocks();

  // The block list and its scroll position live in a shared context, so arriving from a past height would show that
  // height's neighbourhood scrolled away from the tip. Start from the tip once on mount, as the Table does.
  const resetDone = useRef(false);
  useEffect(() => {
    if (!resetDone.current) {
      resetDone.current = true;
      resetBlocksState();
    }
  }, [resetBlocksState]);

  const onBlockClick = useCallback((height: number) => {
    if (height > 0) router.push(`/height/${height}`);
  }, [router]);

  return redesign ? <RedesignChain onBlockClick={onBlockClick} /> : <BlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={-1} />;
}
