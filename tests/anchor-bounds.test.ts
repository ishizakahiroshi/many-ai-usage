import { describe, expect, it } from 'vitest';
import { createAnchorFingerprint } from '../src/content/teach/selector';
import { safeParseProvider, type ProviderConfig } from '../src/shared/schema';

function providerWith(anchor: ReturnType<typeof createAnchorFingerprint>): ProviderConfig {
  return {
    schema: 'many-ai-usage.provider.v1',
    id: 'fixture:bounds',
    displayName: 'Synthetic AI',
    url: 'https://example.test/usage',
    urlMatch: [],
    mode: 'taught',
    displayEnabled: true,
    refreshIntervalMinutes: 15,
    metrics: [{ metricId: 'bounded', label: 'Bounded', kind: 'percent', unit: 'percent', valueAnchor: anchor, enabled: true }],
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    order: 0,
  };
}

describe('teach anchors stay within the stored schema bounds', () => {
  it('handles oversized id, aria-label, role and custom tag names', () => {
    const longId = `u${'x'.repeat(2_100)}`;
    const longLabel = `L${'y'.repeat(2_100)}`;
    const longRole = `r${'z'.repeat(200)}`;
    const longTag = `x-${'w'.repeat(100)}`;
    document.body.innerHTML = `<main><section><p id="${longId}" role="${longRole}">72% remaining</p></section>`
      + `<section><span aria-label="${longLabel}">41% remaining</span></section>`
      + `<section><${longTag}>13% remaining</${longTag}></section></main>`;
    const byId = document.getElementById(longId)!;
    const byLabel = document.querySelector('span')!;
    const byTag = document.querySelector(longTag)!;
    for (const element of [byId, byLabel, byTag]) {
      const anchor = createAnchorFingerprint(element);
      expect(anchor.selectors.every((selector) => selector.length <= 2_048)).toBe(true);
      expect((anchor.role ?? '').length).toBeLessThanOrEqual(160);
      expect((anchor.tagName ?? '').length).toBeLessThanOrEqual(80);
      // The bounded selector still points back at the taught element.
      expect(anchor.selectors).toHaveLength(1);
      expect(document.querySelector(anchor.selectors[0]!)).toBe(element);
      expect(safeParseProvider(providerWith(anchor))).not.toBeNull();
    }
  });

  it('still prefers a short unique id', () => {
    document.body.innerHTML = '<main><p id="quota">72% remaining</p></main>';
    const anchor = createAnchorFingerprint(document.getElementById('quota')!);
    expect(anchor.selectors).toEqual(['p#quota']);
    expect(anchor.tagName).toBe('p');
  });
});
