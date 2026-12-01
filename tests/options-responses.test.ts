import { describe, expect, it } from 'vitest';
import { modeForSave, providerSaved, starterApplyFailed } from '../src/options/responses';

describe('options response handling', () => {
  it('treats only an explicit saved:true reply as a successful save', () => {
    expect(providerSaved({ saved: true })).toBe(true);
    expect(providerSaved({ saved: false, error: 'invalid_provider' })).toBe(false);
    expect(providerSaved({ error: 'synthetic failure' })).toBe(false);
    expect(providerSaved(undefined)).toBe(false);
    expect(providerSaved(null)).toBe(false);
  });

  it('reports a rejected starter import as a failure instead of "already registered"', () => {
    expect(starterApplyFailed({ added: [], skipped: [], replaced: [], error: 'invalid_starter_providers' })).toBe(true);
    expect(starterApplyFailed({ error: 'synthetic failure' })).toBe(true);
    expect(starterApplyFailed(undefined)).toBe(true);
    expect(starterApplyFailed({ added: [], skipped: ['sample:one'], replaced: [] })).toBe(false);
    expect(starterApplyFailed({ added: ['sample:one'], skipped: [], replaced: [] })).toBe(false);
  });

  it('keeps the stored mode on Save unless the user changed the mode in this edit', () => {
    // Teach Done stored 'taught' while the dirty draft still says 'auto'.
    expect(modeForSave('auto', false, 'taught')).toBe('taught');
    expect(modeForSave('embed', true, 'taught')).toBe('embed');
    // New providers have no stored mode yet.
    expect(modeForSave('auto', false, undefined)).toBe('auto');
  });
});
