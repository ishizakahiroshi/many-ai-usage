import { describe, expect, it } from 'vitest';
import { extractValue } from '../src/content/teach/extract';
import { parseResetText } from '../src/content/teach/reset';
import { formatMetric, remainingPercent } from '../src/shared/format';
import type { NormalizedMetric } from '../src/shared/schema';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

describe('compound relative reset times', () => {
  const now = Date.UTC(2026, 6, 1, 0, 0, 0);
  const iso = (offset: number): string => new Date(now + offset).toISOString();

  it('adds every unit of an English countdown', () => {
    expect(parseResetText('Resets in 4 hr 52 min', now)).toBe(iso(4 * HOUR + 52 * MINUTE));
    expect(parseResetText('Resets in 1 day 2 hours', now)).toBe(iso(26 * HOUR));
    expect(parseResetText('Resets in 3h 15m', now)).toBe(iso(3 * HOUR + 15 * MINUTE));
    expect(parseResetText('Resets in 2 hours, 5 requests left', now)).toBe(iso(2 * HOUR));
  });

  it('adds every unit of a Japanese countdown', () => {
    expect(parseResetText('2時間30分後にリセット', now)).toBe(iso(2 * HOUR + 30 * MINUTE));
    expect(parseResetText('リセットまで 5 時間 20 分', now)).toBe(iso(5 * HOUR + 20 * MINUTE));
    expect(parseResetText('リセットまで 5 時間 0 分', now)).toBe(iso(5 * HOUR));
  });

  it('keeps single-unit countdowns unchanged', () => {
    expect(parseResetText('Renews in 6 minutes', now)).toBe(iso(6 * MINUTE));
    expect(parseResetText('リセットまで 2 時間', now)).toBe(iso(2 * HOUR));
  });

  it('stops at a following quantity whose unit is not smaller than the one before it', () => {
    expect(parseResetText('Resets in 2 hours 30 days of history', now)).toBe(iso(2 * HOUR));
    expect(parseResetText('Resets in 5 hours 2 d', now)).toBe(iso(5 * HOUR));
    expect(parseResetText('Resets in 10 min 3 min', now)).toBe(iso(10 * MINUTE));
    expect(parseResetText('Resets in 1 day 2 hours 5 min', now)).toBe(iso(26 * HOUR + 5 * MINUTE));
  });

  it('does not guess when months are mixed with other units', () => {
    expect(parseResetText('Resets in 1 month 2 days', now)).toBeNull();
    expect(parseResetText('1ヶ月3日後にリセット', now)).toBeNull();
  });
});

describe('decimal comma values', () => {
  function valueOf(html: string): ReturnType<typeof extractValue> {
    document.body.innerHTML = html;
    return extractValue(document.querySelector('#value')!);
  }

  it('reads a decimal comma percentage as a fraction, not as a larger number', () => {
    expect(valueOf('<div id="value">12,5 % utilisé</div>')).toMatchObject({ value: 12.5, unit: 'percent' });
    expect(valueOf('<div id="value">45,0 % genutzt</div>')).toMatchObject({ value: 45, unit: 'percent' });
    expect(valueOf('<div id="value">1,5 % used</div>')).toMatchObject({ value: 1.5, unit: 'percent' });
  });

  it('still treats a three-digit group after the comma as a thousands separator', () => {
    expect(valueOf('<div id="value">1,250 / 5,000 requests used</div>')).toMatchObject({ value: 1250, total: 5000, unit: 'requests' });
  });
});

describe('remaining percent for count units', () => {
  function metric(partial: Partial<NormalizedMetric>): NormalizedMetric {
    return {
      id: 'synthetic',
      label: 'Synthetic requests',
      kind: 'count',
      unit: 'requests',
      window: { id: 'synthetic-window', label: 'Synthetic window' },
      used: null,
      remaining: null,
      total: null,
      resetAt: null,
      resetLabel: null,
      confidence: 'taught',
      evidence: { value: '', label: null, reset: null, semanticSignals: [] },
      ...partial,
    };
  }

  it('derives the remaining share from used and total', () => {
    expect(remainingPercent(metric({ used: 450, total: 500 }))).toBeCloseTo(10);
    expect(remainingPercent(metric({ used: 600, total: 500 }))).toBe(0);
  });

  it('keeps the remaining/total calculation when remaining is known', () => {
    expect(remainingPercent(metric({ remaining: 50, used: 450, total: 500 }))).toBeCloseTo(10);
  });

  it('keeps the count display for count units', () => {
    expect(formatMetric(metric({ used: 450, total: 500 }))).toBe('450 / 500 requests');
  });
});
