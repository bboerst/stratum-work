"use client";

import React from "react";
import dynamic from "next/dynamic";
import Blocks from "./Blocks";
import { useRedesign } from "@/lib/RedesignContext";

// The blocks strip above a page: today's chevron strip (Blocks) or, with ENABLE_REDESIGN on, the redesign's compact
// strip (#441). The redesign's code is loaded only when it renders, so with the setting off nothing changes.
const CompactBlocksStrip = dynamic(() => import("./redesign/BlocksStrip"), {
  // keeps the strip's height while its code loads, so the page below doesn't jump
  loading: () => <div className="h-[84px]" aria-hidden="true" />,
});

export interface BlocksStripProps {
  /** A block was chosen: its height, or -1 for the height being mined. */
  onBlockClick?: (height: number) => void;
  /** The height the page shows: -1 for the height being mined (live), null for none. */
  selectedBlockHeight?: number | null;
}

export default function BlocksStrip(props: BlocksStripProps) {
  return useRedesign() ? <CompactBlocksStrip {...props} /> : <Blocks {...props} />;
}
