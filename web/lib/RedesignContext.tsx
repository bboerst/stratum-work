"use client";

import { createContext, useContext } from "react";

// Whether the redesign (#437) is on, for client components that render differently with it (the blocks strip, #441).
// The value comes from the server (app/layout.tsx reads ENABLE_REDESIGN, lib/redesign.ts) through SiteBar, so the
// server and the browser render the same thing. Off when there is no provider.
const RedesignContext = createContext(false);

export const RedesignProvider = RedesignContext.Provider;

export function useRedesign(): boolean {
  return useContext(RedesignContext);
}
