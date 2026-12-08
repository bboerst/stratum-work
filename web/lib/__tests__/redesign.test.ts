import { describe, expect, test } from 'vitest';
import { redesignEnabled } from '../redesign';

// The redesign is off unless ENABLE_REDESIGN is exactly "true" (#438): today's site stays the default.
describe('redesignEnabled', () => {
  test('off when unset or anything but true', () => {
    for (const v of [undefined, '', 'false', '0', '1', 'yes', 'on']) expect(redesignEnabled({ ENABLE_REDESIGN: v })).toBe(false);
  });
  test('on for true, any case', () => {
    for (const v of ['true', 'TRUE', ' True ']) expect(redesignEnabled({ ENABLE_REDESIGN: v })).toBe(true);
  });
});
