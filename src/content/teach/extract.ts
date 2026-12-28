import type { MetricUnit } from '../../shared/schema';
import { isResetLabelText, NON_RESET_UPDATE } from './reset';

export interface ExtractedValue {
  value: number | null;
  used: number | null;
  remaining: number | null;
  total: number | null;
  unit: MetricUnit;
  evidence: string;
  semanticSignals: string[];
}

// '1,234,567.89' first: without it the match starts at the last two groups ('234,567').
const NUMBER = '-?(?:\\d{1,3}(?:,\\d{3})+(?!\\d)(?:\\.\\d+)?|\\d{1,3}(?:\\.\\d{3})+,\\d{1,2}(?!\\d)|\\d+(?:[,.]\\d+)?)';

function isYear(value: number, raw: string): boolean {
  // Nobody writes a year as '2,026', so a separator means a count.
  return /^\d{4}$/.test(raw) && value >= 1900 && value <= 2100;
}

function numberValue(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  // '12,5' / '45,0' use the comma as the decimal mark (fr/de UIs). A three-digit group after the
  // comma ('1,250') stays a thousands separator.
  const normalized = /^-?\d+(?:\.\d{3})*,\d{1,2}$/.test(trimmed)
    ? trimmed.replace(/\./g, '').replace(',', '.')
    : trimmed.replace(/,/g, '');
  const match = normalized.match(new RegExp(NUMBER));
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isFinite(number) ? number : null;
}

function unitFor(text: string): MetricUnit {
  if (/%/.test(text)) return 'percent';
  if (/\$|usd|dollar/i.test(text)) return 'dollars';
  if (/credit|クレジット/i.test(text)) return 'credits';
  if (/token|トークン/i.test(text)) return 'tokens';
  if (/request|リクエスト/i.test(text)) return 'requests';
  if (/session|セッション/i.test(text)) return 'sessions';
  return 'custom';
}

function preferredNumber(context: string): { value: number | null; unit: MetricUnit; pair?: [number, number] } {
  const percentMatches = Array.from(context.matchAll(new RegExp(`(${NUMBER})\\s*%`, 'g')));
  for (const match of percentMatches) {
    const value = numberValue(match[1]);
    if (value != null && value >= 0 && value <= 100 && !isYear(value, match[1])) return { value, unit: 'percent' };
  }
  const dated = /\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}\s*年\s*\d{1,2}\s*月/.test(context);
  const pair = context.match(new RegExp(`(?:\\$\\s*)?(${NUMBER})\\s*(?:/|of|out\\s+of)\\s*(?:\\$\\s*)?(${NUMBER})(?:\\s*(requests?|credits?|tokens?|sessions?|リクエスト|クレジット|トークン|セッション))?`, 'i'));
  if (pair) {
    const first = numberValue(pair[1]);
    const total = numberValue(pair[2]);
    // '450 / 2000 requests' is a limit; '12/2026' without a unit or currency stays a date.
    const counted = pair[3] != null || pair[0].includes('$');
    if (first != null && total != null && (counted || (!dated && !isYear(first, pair[1]) && !isYear(total, pair[2])))) {
      return { value: first, unit: unitFor(context), pair: [first, total] };
    }
  }
  // A missing numerator leaves only the limit.
  if (/(?:[—–-]+|n\/a)\s*(?:\/|of\b|out\s+of\b)/i.test(context)) return { value: null, unit: unitFor(context) };
  const unitMatch = context.match(new RegExp(`(?:\\$\\s*)?(${NUMBER})\\s*(requests?|credits?|tokens?|sessions?|usd|dollars?|リクエスト|クレジット|トークン|セッション)`, 'i'));
  if (unitMatch) {
    const value = numberValue(unitMatch[1]);
    if (value != null && !isYear(value, unitMatch[1])) return { value, unit: unitFor(unitMatch[0]) };
  }
  if (dated || isResetLabelText(context) || NON_RESET_UPDATE.test(context) || /\d{1,2}[:：]\d{2}/.test(context)) {
    return { value: null, unit: unitFor(context) };
  }
  for (const match of context.matchAll(new RegExp(NUMBER, 'g'))) {
    const value = numberValue(match[0]);
    if (value != null && !isYear(value, match[0])) return { value, unit: unitFor(context) };
  }
  // '2000 credits' with no other number around: the unit says it is a count, not a year.
  if (unitMatch) return { value: numberValue(unitMatch[1]), unit: unitFor(unitMatch[0]) };
  return { value: null, unit: unitFor(context) };
}

/** Extract one visible metric from a taught element. This function never performs I/O. */
export function extractValue(element: Element): ExtractedValue {
  const evidence = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const parent = element.parentElement;
  const parentEvidence = (parent?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const needsNearbyUnit = !/%|\$|\/|\b(?:requests?|credits?|tokens?|sessions?|usd|dollars?)\b|リクエスト|クレジット|トークン|セッション/i.test(evidence);
  const localParent = parent && !['body', 'html'].includes(parent.tagName.toLowerCase()) && parent.childElementCount <= 2;
  let context = `${element.getAttribute('aria-label') ?? ''} ${evidence}`.trim();
  let preferred = preferredNumber(context);
  if (localParent && parentEvidence !== evidence && parentEvidence.length <= 240) {
    const adjacent = parentEvidence.replace(evidence, '');
    // A label can locate a nearby value. Keep a selected number or placeholder intact.
    if (needsNearbyUnit || (!/\d/.test(adjacent) && /used|remaining|left|使用済|残り|已用|剩余/i.test(adjacent))) {
      const expanded = `${context} ${parentEvidence}`.trim();
      const candidate = preferredNumber(expanded);
      const ownValue = preferred.value ?? numberValue(evidence);
      if (candidate.value === ownValue || (ownValue == null && evidence && !/^(?:[—–-]+|n\/a)$/i.test(evidence))) {
        context = expanded;
        preferred = candidate;
      }
    }
  }
  const unit = preferred.unit;
  const signal = context.match(/used|remaining|left|使用済|残り|已用|剩余/i)?.[0];
  const used = signal ? /used|使用済|已用/i.test(signal) : /usage|使用/i.test(context);
  const remaining = !!signal && !used;
  const semanticSignals = used ? ['used'] : remaining ? ['remaining'] : [];

  const ariaValue = numberValue(element.getAttribute('aria-valuenow'));
  if (ariaValue != null) {
    // Chart shells often expose aria-valuenow="0" while the visible label says "62% 使用済".
    // Prefer the explicit percent text in that case; keep real aria values (e.g. 37) otherwise.
    const textHasBetterPercent = ariaValue === 0
      && preferred.value != null
      && preferred.value > 0
      && preferred.unit === 'percent';
    if (!textHasBetterPercent) {
      const max = numberValue(element.getAttribute('aria-valuemax'));
      // aria-valuenow and aria-valuemax share one scale. When the surrounding context says the
      // metric is a percentage (or supplies no count unit), normalize the ratio to percent rather
      // than returning the inconsistent combination value=3, total=5, unit=percent.
      const forcePercent = max != null && max > 0 && (unit === 'custom' || unit === 'percent');
      const value = forcePercent ? (ariaValue / max) * 100 : ariaValue;
      const resolvedUnit = forcePercent ? 'percent' : unit;
      const resolvedTotal = resolvedUnit === 'percent' ? 100 : max;
      return { value, used: used ? value : null, remaining: !used && (remaining || resolvedUnit === 'percent') ? value : null, total: resolvedTotal, unit: resolvedUnit, evidence, semanticSignals: [...semanticSignals, 'aria-valuenow'] };
    }
  }

  if (element instanceof HTMLElement && element.tagName.toLowerCase() === 'progress') {
    const value = numberValue(element.getAttribute('value'));
    const max = numberValue(element.getAttribute('max')) ?? 1;
    const percentage = value != null && max > 0 ? (value / max) * 100 : null;
    return { value: percentage, used: semanticSignals.includes('used') ? percentage : null, remaining: semanticSignals.includes('remaining') || !semanticSignals.includes('used') ? percentage : null, total: 100, unit: 'percent', evidence, semanticSignals: [...semanticSignals, 'progress'] };
  }

  const value = preferred.value;
  if (preferred.pair) {
    const [first, total] = preferred.pair;
    return { value: first, used: semanticSignals.includes('remaining') ? null : first, remaining: semanticSignals.includes('remaining') ? first : null, total, unit, evidence, semanticSignals: [...semanticSignals, 'used-total'] };
  }
  return { value, used: used ? value : null, remaining: !used && (remaining || unit === 'percent') ? value : null, total: unit === 'percent' ? 100 : null, unit, evidence, semanticSignals };
}

export const extractElementValue = extractValue;
export const extractMetricValue = extractValue;
