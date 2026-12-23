'use client';

import React, { createContext, useCallback, useContext, useMemo, useState, ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { StratumV1Data } from './types';

interface SelectedTemplateContextType {
  selectedTemplate: StratumV1Data | null;
  setSelectedTemplate: (template: StratumV1Data | null) => void;
}

export interface SelectedTemplateState {
  pathname: string | null;
  template: StratumV1Data | null;
}

/**
 * Keeps a selected template only while the browser stays on the same pathname (#433).
 * Navigating from `/height/A` to `/height/B` (or any other route) clears the selection immediately,
 * and returning to `/height/A` later does not resurrect it.
 */
export function selectedTemplateForPath(
  state: SelectedTemplateState,
  pathname: string | null,
): SelectedTemplateState {
  if (state.pathname === pathname) return state;
  return { pathname, template: null };
}

/**
 * Guards a height page against ever showing a template that belongs to another height (or when viewing
 * realtime/invalid height `-1` / `null`).
 */
export function selectedTemplateForHeight(
  template: StratumV1Data | null,
  blockHeight: number | null,
): StratumV1Data | null {
  if (!template || blockHeight === null || blockHeight <= 0) return null;
  return template.height === blockHeight ? template : null;
}

const SelectedTemplateContext = createContext<SelectedTemplateContextType | undefined>(undefined);

export function SelectedTemplateProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [state, setState] = useState<SelectedTemplateState>(() => ({ pathname, template: null }));

  // Clear selection while rendering a new route (React's "adjust state when a prop changes" pattern,
  // matching DataStreamContext.tsx) so the destination page never renders a frame with the previous
  // height's details panel.
  const current = selectedTemplateForPath(state, pathname);
  if (current !== state) {
    setState(current);
  }

  const setSelectedTemplate = useCallback(
    (template: StratumV1Data | null) => {
      setState({ pathname, template });
    },
    [pathname],
  );

  const value = useMemo<SelectedTemplateContextType>(
    () => ({ selectedTemplate: current.template, setSelectedTemplate }),
    [current.template, setSelectedTemplate],
  );

  return (
    <SelectedTemplateContext.Provider value={value}>
      {children}
    </SelectedTemplateContext.Provider>
  );
}

export function useSelectedTemplate() {
  const context = useContext(SelectedTemplateContext);
  if (context === undefined) {
    throw new Error('useSelectedTemplate must be used within a SelectedTemplateProvider');
  }
  return context;
}