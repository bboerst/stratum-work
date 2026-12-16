"use client";
import React from "react";
import dynamic from "next/dynamic";
import { useRedesign } from "@/lib/RedesignContext";
import ClassicHome from "../components/ClassicHome";

// With ENABLE_REDESIGN on, the redesign's Home (#446): the live templates table with the detail panel beside it. Its
// code loads only when it renders, so with the setting off nothing changes (ClassicHome is today's page).
const RedesignHome = dynamic(() => import("../components/redesign/Home"));

export default function HomePage() {
  return useRedesign() ? <RedesignHome /> : <ClassicHome />;
}
