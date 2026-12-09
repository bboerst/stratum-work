"use client";

import React from "react";
import dynamic from "next/dynamic";
import Navigation from "./Navigation";

// The top bar: today's (Navigation) or, with ENABLE_REDESIGN on, the redesign's (#438). The redesign's code is loaded
// only when it renders, so with the setting off the browser downloads none of it.
const TopBar = dynamic(() => import("./redesign/TopBar"));

export default function SiteBar({ redesign, children }: { redesign: boolean; children: React.ReactNode }) {
  return redesign ? <TopBar>{children}</TopBar> : <Navigation>{children}</Navigation>;
}
