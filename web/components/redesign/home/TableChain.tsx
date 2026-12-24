"use client";

import React from "react";
import CompactBlocksStrip from "../BlocksStrip";
import ChangeFeed from "./ChangeFeed";
import { useTemplateChanges, useTipPools } from "@/visuals/framework/data";

/** The chain as on Home: "latest changes" in front of the tall cubes (/table, /timing, /sankey, #478). */
export default function TableChain({ onBlockClick }: { onBlockClick: (height: number) => void }) {
  const { height, latestAt } = useTipPools();
  const changes = useTemplateChanges();
  return <CompactBlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={-1} slot={<ChangeFeed height={height} events={changes} latestAt={latestAt} />} tall />;
}
