"use client";

import React from "react";
import CompactBlocksStrip from "../BlocksStrip";
import ChangeFeed from "./ChangeFeed";
import { useTemplateChanges, useTipPools } from "@/visuals/framework/data";

/** The chain as on the redesign's Home: "latest changes" in front of the tall cubes (/table with the redesign on, #478). */
export default function TableChain({ onBlockClick }: { onBlockClick: (height: number) => void }) {
  const { height } = useTipPools();
  const changes = useTemplateChanges();
  return <CompactBlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={-1} slot={<ChangeFeed height={height} events={changes} />} tall />;
}
