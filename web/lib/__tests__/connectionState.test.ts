import { describe, expect, test } from 'vitest';
import { connectionState } from '../connectionState';

describe('connectionState', () => {
  test('connected: live, or paused', () => {
    expect(connectionState(true, false, true, false)).toBe('live');
    expect(connectionState(true, true, true, true)).toBe('paused');
  });
  test('a page load is connecting, not reconnecting, until the grace period ends', () => {
    expect(connectionState(false, false, false, false)).toBe('connecting');
    expect(connectionState(false, false, false, true)).toBe('reconnecting');
  });
  test('a lost connection is reconnecting, paused or not', () => {
    expect(connectionState(false, false, true, false)).toBe('reconnecting');
    expect(connectionState(false, true, true, false)).toBe('reconnecting');
  });
});
