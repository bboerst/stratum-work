"use client";
import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import TableChain from "./redesign/home/TableChain";
import { useBlocks } from "@/lib/BlocksContext";

/**
 * The chain strip on a live view that has no past heights of its own (Timing, Sankey) (#389, #478): latest changes in
 * front of the tall block cubes. It reads the same shared stream and block list as Home and /table, so it opens no
 * connection. Clicking a past block opens its Block page (/height/N).
 */
export default function LiveBlocksStrip() {
  const router = useRouter();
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

  return <TableChain onBlockClick={onBlockClick} />;
}
