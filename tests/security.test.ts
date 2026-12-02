import { describe, expect, it } from 'vitest';
import { createDeviceSecret, hashSecret, secretMatches } from '../src/security.js';

describe('device secrets', () => {
  it('creates unique high-entropy URL-safe secrets and hashes them', () => {
    const first = createDeviceSecret();
    const second = createDeviceSecret();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashSecret(first)).not.toBe(first);
    expect(secretMatches(first, hashSecret(first))).toBe(true);
    expect(secretMatches(second, hashSecret(first))).toBe(false);
  });
});
