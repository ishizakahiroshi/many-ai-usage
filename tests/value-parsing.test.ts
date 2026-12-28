import { describe, expect, it } from 'vitest';
import { extractValue } from '../src/content/teach/extract';
import { makeMetric } from '../src/content/teach/picker';
import { readTaught } from '../src/content/teach/read';
import { parseResetText } from '../src/content/teach/reset';
import { formatMetric, remainingPercent, resetLabel } from '../src/shared/format';
import type { NormalizedMetric, ProviderConfig } from '../src/shared/schema';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

describe('taught values on the dashboard', () => {
  function read(metrics: ProviderConfig['metrics']) {
    const now = '2026-07-16T00:00:00.000Z';
    return readTaught(document, {
      schema: 'many-ai-usage.provider.v1', id: 'fixture:limits', displayName: 'Synthetic AI',
      url: 'https://example.test/usage', urlMatch: [], mode: 'taught', displayEnabled: true,
      refreshIntervalMinutes: 15, metrics, createdAt: now, updatedAt: now, order: 0,
    }, Date.parse(now));
  }

  function teach(html: string) {
    document.body.innerHTML = html;
    return makeMetric(document.body.firstElementChild!);
  }

  it('uses the numerator of an unqualified ratio as used, including zero', () => {
    const metric = teach('<p>450 / 500 requests</p>');
    expect(remainingPercent(read([metric]).metrics[0])).toBe(10);
    document.body.innerHTML = '<p>0 / 500 requests</p>';
    expect(remainingPercent(read([metric]).metrics[0])).toBe(100);
    const left = teach('<p>50 / 500 requests remaining</p>');
    expect(remainingPercent(read([left]).metrics[0])).toBe(10);
  });

  it('uses the ratio when an earlier picker saved it as an absolute value', () => {
    const metric = teach('<p>450 / 500 requests</p>');
    expect(remainingPercent(read([{ ...metric, interpretation: 'absolute_value' }]).metrics[0])).toBe(10);
  });

  it('keeps the used label beside a selected percentage', () => {
    document.body.innerHTML = '<div><span>42%</span> used</div>';
    const metric = makeMetric(document.querySelector('span')!);
    expect(formatMetric(read([metric]).metrics[0])).toBe('58%');
  });

  it('does not invent a limit of 100 for a fallback count', () => {
    const metric = teach('<p id="old">10 / 50 requests used</p>');
    document.body.innerHTML = '<strong>20 requests used</strong>';
    expect(remainingPercent(read([metric]).metrics[0])).toBeNull();
  });

  it('borrows the unit from a parent without borrowing a different value', () => {
    for (const [html, expected] of [
      ['<div>40 requests used<span>3</span></div>', 3],
      ['<div><span>—</span><span>70% used</span></div>', null],
      ['<div><span>80</span> Resets in 5 hours</div>', 80],
    ] as const) {
      document.body.innerHTML = html;
      expect(extractValue(document.querySelector('span')!).value, html).toBe(expected);
    }
  });

  it('reads dot groups followed by an explicit decimal comma', () => {
    const metric = teach('<p>1.250,78 / 3.000,00 credits used</p>');
    expect(read([metric]).metrics[0]).toMatchObject({ used: 1250.78, total: 3000 });
  });

  it('keeps an explicit remaining label under a usage heading', () => {
    const metric = teach('<p>Weekly usage: 80% remaining</p>');
    expect(formatMetric(read([metric]).metrics[0])).toBe('80%');
  });

  it('matches the first percentage to its own label when both shares are present', () => {
    for (const text of ['70% remaining, 30% used', '30% used, 70% remaining']) {
      const metric = teach(`<p>${text}</p>`);
      expect(formatMetric(read([metric]).metrics[0]), text).toBe('70%');
    }
  });

  it('shows a used count even when the page gives no limit', () => {
    const metric = teach('<p>400 credits used</p>');
    const [value] = read([metric]).metrics;
    expect(formatMetric(value)).toBe('400 credits');
    expect(remainingPercent(value)).toBeNull();
  });

  it('shows zero remaining for over-quota usage', () => {
    const metric = teach('<p>120% used</p>');
    expect(formatMetric(read([metric]).metrics[0])).toBe('0%');
  });

  it('keeps the used signal when an older metric has no interpretation', () => {
    const metric = teach('<p>30% used</p>');
    delete metric.interpretation;
    expect(formatMetric(read([metric]).metrics[0])).toBe('70%');
  });

  it('keeps a percent scale when aria-valuemax is omitted', () => {
    const metric = teach('<p aria-valuenow="30" aria-label="30% used">30%</p>');
    expect(formatMetric(read([metric]).metrics[0])).toBe('70%');
  });

  it('does not take a limit or a reset date for a missing reading', () => {
    const metric = teach('<p id="value">70% remaining</p>');
    for (const text of [
      '— / 500 requests', 'N/A / 500', '20 / 80', 'Last updated: 09:15',
      '最終更新: 2026年7月24日 9:15', 'Resets in 3 hours', 'リセットまで 5 時間', '2026年7月24日 9:15 にリセット',
    ]) {
      document.querySelector('#value')!.textContent = text;
      expect(read([metric]).status, text).toBe('no_data');
    }
  });

  it('does not turn an update age or a calendar date into a quantity', () => {
    for (const text of ['Last updated 5 minutes ago', '最終更新 5分前', 'Resets on 07/24/2026 at 09:15']) {
      document.body.innerHTML = `<p>${text}</p>`;
      expect(extractValue(document.body.firstElementChild!).value, text).toBeNull();
    }
  });

  it('does not convert a different unit to the taught unit during recovery', () => {
    const metric = teach('<p id="old">40 / 50 requests used</p>');
    document.body.innerHTML = '<strong>70% used</strong>';
    expect(read([metric]).status).toBe('no_data');
  });

  it('does not fill a missing value from another live selector or its container', () => {
    document.body.innerHTML = '<section><p id="a">20% used</p></section><section><p id="b">70% used</p></section>';
    const a = makeMetric(document.querySelector('#a')!, 'a');
    const b = makeMetric(document.querySelector('#b')!, 'b');
    document.querySelector('#a')!.textContent = '—';
    for (const order of [[a, b], [b, a]]) {
      const result = read(order);
      expect(result.metrics.map((item) => item.id)).toEqual(['b']);
      expect(result.status).toBe('warning');
      expect(result.lastFailureReason).toBeTruthy();
    }
  });
});

describe('compound relative reset times', () => {
  const now = Date.UTC(2026, 6, 1, 0, 0, 0);
  const iso = (offset: number): string => new Date(now + offset).toISOString();

  it('keeps the page clock instead of adding 24 hours to the time of capture', () => {
    expect(parseResetText('Resets tomorrow at 09:00 UTC', now)).toBeNull();
    expect(parseResetText('明日 9時にリセット', now)).toBeNull();
  });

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

describe('large and year-like counts', () => {
  function valueOf(html: string): ReturnType<typeof extractValue> {
    document.body.innerHTML = html;
    return extractValue(document.querySelector('#value')!);
  }

  it('reads every group of a number with several thousands separators', () => {
    expect(valueOf('<div id="value">1,234,567 / 5,000,000 tokens used</div>'))
      .toMatchObject({ value: 1_234_567, total: 5_000_000, unit: 'tokens' });
    expect(valueOf('<div id="value">12,345,678 tokens remaining</div>')).toMatchObject({ value: 12_345_678, unit: 'tokens' });
  });

  it('does not name the metric after leftover separators', () => {
    document.body.innerHTML = '<section><h3>Monthly pool</h3><div><span id="value">1,234,567 / 5,000,000 tokens used</span></div></section>';
    expect(makeMetric(document.querySelector('#value')!).label).toBe('Monthly pool');
    document.body.innerHTML = '<div><span id="value">1,234,567 / 5,000,000 tokens used</span></div>';
    expect(makeMetric(document.querySelector('#value')!).label).toBe('Taught metric');
  });

  it('keeps the cents of an amount with a thousands separator', () => {
    expect(valueOf('<div id="value">$1,250.50 / $3,000.00</div>')).toMatchObject({ value: 1250.5, total: 3000, unit: 'dollars' });
    expect(valueOf('<div id="value">$1,250.50</div>')).toMatchObject({ value: 1250.5, unit: 'dollars' });
  });

  it('does not take a limit such as 2,000 for a calendar year', () => {
    expect(valueOf('<div id="value">450 / 2,000 requests used</div>')).toMatchObject({ value: 450, total: 2000, unit: 'requests' });
    expect(valueOf('<div id="value">450 / 2000 requests used</div>')).toMatchObject({ value: 450, total: 2000, unit: 'requests' });
    expect(valueOf('<div id="value">2,000 credits remaining</div>')).toMatchObject({ value: 2000, unit: 'credits' });
    expect(valueOf('<div id="value">2000 credits remaining</div>')).toMatchObject({ value: 2000, unit: 'credits' });
  });

  it('still leaves out a month/year pair and a year next to a real count', () => {
    expect(valueOf('<div id="value">Plan 12/2026</div>').total).toBeNull();
    expect(valueOf('<div id="value">Updated 2026 Credits 50</div>').value).toBe(50);
  });
});

describe('reset times on a 12-hour clock', () => {
  const now = new Date(2026, 6, 1, 0, 0).getTime();

  it('reads PM and AM after the time', () => {
    expect(parseResetText('Resets 2026-07-24 9:15 PM', now)).toBe(new Date(2026, 6, 24, 21, 15).toISOString());
    expect(parseResetText('Resets 2026/07/24 12:05 a.m.', now)).toBe(new Date(2026, 6, 24, 0, 5).toISOString());
    expect(parseResetText('Resets 2026-07-24 12:05 pm', now)).toBe(new Date(2026, 6, 24, 12, 5).toISOString());
  });

  it('reads 午前 and 午後 before the time', () => {
    expect(parseResetText('2026年7月24日 午後9:15 にリセット', now)).toBe(new Date(2026, 6, 24, 21, 15).toISOString());
    expect(parseResetText('2026年7月24日 午前0:15 にリセット', now)).toBe(new Date(2026, 6, 24, 0, 15).toISOString());
    expect(parseResetText('リセット: 2026/07/24 午後9:15', now)).toBe(new Date(2026, 6, 24, 21, 15).toISOString());
  });

  it('keeps the page text when the clock cannot be read', () => {
    expect(parseResetText('Resets 2026-07-24 21:15 PM', now)).toBeNull();
    expect(parseResetText('2026年7月24日 午後9時15分にリセット', now)).toBeNull();
    expect(parseResetText('2026年7月24日 9:15 PM にリセット', now)).toBeNull();
    expect(parseResetText('2026年7月24日(金) 9:15 にリセット', now)).toBeNull();
    expect(parseResetText('Resets 2026-07-24 at 9:15', now)).toBeNull();
  });

  it('reads UTC as UTC and does not take another zone for local time', () => {
    expect(parseResetText('Resets 2026-07-24 09:15 UTC', now)).toBe('2026-07-24T09:15:00.000Z');
    expect(parseResetText('Resets 2026-07-24 09:15 PST', now)).toBeNull();
    expect(parseResetText('Resets 2026-07-24 09:15 GMT+9', now)).toBeNull();
    expect(parseResetText('Resets 2026-07-24', now)).toBe(new Date(2026, 6, 24).toISOString());
  });

  it('reads JST, with or without brackets', () => {
    expect(parseResetText('Resets 2026-07-24 09:15 JST', now)).toBe('2026-07-24T00:15:00.000Z');
    expect(parseResetText('Resets 2026-07-24 9:15 PM (JST)', now)).toBe('2026-07-24T12:15:00.000Z');
    expect(parseResetText('2026年7月24日 9:15 JST にリセット', now)).toBe('2026-07-24T00:15:00.000Z');
    expect(parseResetText('2026年7月24日 9:15（JST）にリセット', now)).toBe('2026-07-24T00:15:00.000Z');
  });

  it('reads bracketed UTC and offsets', () => {
    expect(parseResetText('Resets 2026-07-24 15:00 (UTC)', now)).toBe('2026-07-24T15:00:00.000Z');
    expect(parseResetText('Resets 2026-07-24 15:00 (+09:00)', now)).toBe('2026-07-24T06:00:00.000Z');
    expect(parseResetText('2026年7月24日 15:00 UTC にリセット', now)).toBe('2026-07-24T15:00:00.000Z');
    expect(parseResetText('Resets 2026-07-24 15:00 +09:00 (JST)', now)).toBe('2026-07-24T06:00:00.000Z');
  });

  it('keeps the page text for any other zone name', () => {
    for (const zone of ['(PST)', 'BST', 'IST', 'CEST', 'ET', '(UTC+9)', '(GMT-3)', 'Pacific Time', '(America/New_York)']) {
      expect(parseResetText(`Resets 2026-07-24 15:00 ${zone}`, now), zone).toBeNull();
    }
    expect(parseResetText('Resets 2026-07-24 (UTC)', now)).toBeNull();
  });

  it('keeps the page text when the zone is named ahead of the date', () => {
    expect(parseResetText('Reset time (UTC): 2026-07-24 15:00', now)).toBeNull();
    expect(parseResetText('リセット日時(JST): 2026/07/24 15:00', now)).toBeNull();
    expect(parseResetText('リセット(UTC) 2026年7月24日 15:00', now)).toBeNull();
    expect(parseResetText('Reset time (UTC): 2026-07-24T15:00:00Z', now)).toBe('2026-07-24T15:00:00.000Z');
  });

  it('still reads local times followed by ordinary words', () => {
    const local = new Date(2026, 6, 24, 15, 0).toISOString();
    for (const rest of ['(5 days left)', 'local time', '(local time)', 'Upgrade for more', '.']) {
      expect(parseResetText(`Resets 2026-07-24 15:00 ${rest}`, now), rest).toBe(local);
    }
    expect(parseResetText('Resets 2026-07-24 (5 days left)', now)).toBe(new Date(2026, 6, 24).toISOString());
  });
});

describe('reset label text', () => {
  it('keeps the zone at the end of a time that was not read', () => {
    const text = 'Resets 2026-07-24 09:15 PST';
    expect(resetLabel({ resetAt: null, resetLabel: text } as NormalizedMetric)).toBe(text);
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

  it('does not print the internal name of an unknown unit', () => {
    expect(formatMetric(metric({ unit: 'custom', remaining: 12 }))).toBe('12');
    expect(formatMetric(metric({ unit: 'custom', used: 12, total: 50 }))).toBe('12 / 50');
  });
});
