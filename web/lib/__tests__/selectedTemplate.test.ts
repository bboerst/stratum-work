import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StratumV1Data } from '../types';

let mockPathname: string | null = '/height/900000';

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

import {
  SelectedTemplateProvider,
  selectedTemplateForHeight,
  selectedTemplateForPath,
  useSelectedTemplate,
  type SelectedTemplateState,
} from '../SelectedTemplateContext';

function sampleTemplate(height: number, pool = 'Pool A'): StratumV1Data {
  return {
    pool_name: pool,
    timestamp: '18ec33d2a3e7a034',
    job_id: `${pool}-${height}`,
    height,
    prev_hash: '00',
    version: '20000000',
    coinbase1: '',
    coinbase2: '',
    extranonce1: '',
    extranonce2_length: 8,
    clean_jobs: false,
    first_transaction: '',
    fee_rate: '',
    merkle_branches: [],
  };
}

describe('selectedTemplateForPath (#433)', () => {
  it('keeps the selected template while interacting within the same height page', () => {
    const t1 = sampleTemplate(900_000, 'Pool A');
    const t2 = sampleTemplate(900_000, 'Pool B');
    const selected: SelectedTemplateState = { pathname: '/height/900000', template: t1 };

    // Re-renders on the same pathname preserve the exact state object and selection.
    expect(selectedTemplateForPath(selected, '/height/900000')).toBe(selected);
    expect(selectedTemplateForPath(selected, '/height/900000').template).toBe(t1);

    // Selecting another template or closing works on the same height.
    const switched: SelectedTemplateState = { pathname: '/height/900000', template: t2 };
    expect(selectedTemplateForPath(switched, '/height/900000').template).toBe(t2);
    const closed: SelectedTemplateState = { pathname: '/height/900000', template: null };
    expect(selectedTemplateForPath(closed, '/height/900000').template).toBeNull();
  });

  it('clears the selected template when navigating from /height/A to /height/B, and never resurrects it on return', () => {
    const tA = sampleTemplate(900_000);
    const onA: SelectedTemplateState = { pathname: '/height/900000', template: tA };

    const onB = selectedTemplateForPath(onA, '/height/900001');
    expect(onB).toEqual({ pathname: '/height/900001', template: null });

    // Navigating back to /height/A must stay cleared.
    const backOnA = selectedTemplateForPath(onB, '/height/900000');
    expect(backOnA).toEqual({ pathname: '/height/900000', template: null });
  });

  it('clears the selected template when navigating to /, /height/-1, or /template/<pool>', () => {
    const onA: SelectedTemplateState = { pathname: '/height/900000', template: sampleTemplate(900_000) };

    expect(selectedTemplateForPath(onA, '/')).toEqual({ pathname: '/', template: null });
    expect(selectedTemplateForPath(onA, '/height/-1')).toEqual({ pathname: '/height/-1', template: null });
    expect(selectedTemplateForPath(onA, '/template/Pool%20A')).toEqual({ pathname: '/template/Pool%20A', template: null });
  });
});

describe('selectedTemplateForHeight (#433)', () => {
  it('returns the template only when it belongs to the active positive block height', () => {
    const tA = sampleTemplate(900_000);
    expect(selectedTemplateForHeight(tA, 900_000)).toBe(tA);
    expect(selectedTemplateForHeight(tA, 900_001)).toBeNull();
    expect(selectedTemplateForHeight(tA, -1)).toBeNull();
    expect(selectedTemplateForHeight(tA, 0)).toBeNull();
    expect(selectedTemplateForHeight(tA, null)).toBeNull();
    expect(selectedTemplateForHeight(null, 900_000)).toBeNull();
  });
});

describe('SelectedTemplateProvider', () => {
  beforeEach(() => {
    mockPathname = '/height/900000';
  });

  function Reader() {
    const { selectedTemplate } = useSelectedTemplate();
    return React.createElement('span', null, selectedTemplate ? selectedTemplate.pool_name : 'none');
  }

  it('provides null initially on a height route and on other routes', () => {
    const htmlA = renderToStaticMarkup(
      React.createElement(SelectedTemplateProvider, null, React.createElement(Reader)),
    );
    expect(htmlA).toBe('<span>none</span>');

    mockPathname = '/height/900001';
    const htmlB = renderToStaticMarkup(
      React.createElement(SelectedTemplateProvider, null, React.createElement(Reader)),
    );
    expect(htmlB).toBe('<span>none</span>');
  });

  it('throws when useSelectedTemplate is called outside SelectedTemplateProvider', () => {
    expect(() => renderToStaticMarkup(React.createElement(Reader))).toThrow(
      'useSelectedTemplate must be used within a SelectedTemplateProvider',
    );
  });
});
