import type { AnchorFingerprint } from '../../shared/schema';
import { createAnchorFingerprint } from './selector';

const RESET_WORDS = /(\b(?:reset|resets|renew|renews|next\s+window)\b|リセット|次回\s*更新|更新\s*(?:まで|後|予定)|(?:に|で)\s*更新(?:され(?:る|ます)?)?|次のウィンドウ|下次)/i;
export const NON_RESET_UPDATE = /(\b(?:last\s+updated|last\s+update|updated\s+at)\b|最終\s*更新|(?:^|[\s(（])更新日時?\s*[:：])/i;
/** Slash/ISO dates, relative countdowns, and Grok-style「2026年7月24日 9:15」. */
const RESET_VALUE = /(\d{4}[\/.\-]\d{1,2}[\/.\-]\d{1,2}|\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|(?:in|within)\s+\d+(?:\.\d+)?\s*(?:months?|mos?|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b|\d+(?:\.\d+)?\s*(?:(?:か|ヶ|箇)?月|分|時間|日)\s*(?:後|まで)|(?:リセット|更新)\s*まで\s*\d+(?:\.\d+)?\s*(?:(?:か|ヶ|箇)?月|分|時間|日)|tomorrow|明日|明天)/i;

const MAX_PAST_RESET_MS = 5 * 60_000;

function compactText(element: Element): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Direct text nodes only — safe on large SPA shells. */
function ownDirectText(element: Element): string {
  let text = '';
  for (const child of element.childNodes) {
    if (child.nodeType !== Node.TEXT_NODE) continue;
    text += child.textContent ?? '';
    if (text.length > 200) break;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Compact label text without walking a huge subtree's textContent.
 * Full textContent is only used for small nodes (reset chips are short).
 */
function compactLabelText(element: Element): string {
  if (element.childElementCount > 12) return ownDirectText(element);
  let nested = 0;
  for (const child of element.children) {
    nested += child.childElementCount;
    if (nested > 32) return ownDirectText(element);
  }
  return compactText(element);
}

const RESET_SCAN_BUDGET = 80;
const RESET_HUGE_CHILD = 200;

function hasResetIntent(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim();
  return !NON_RESET_UPDATE.test(compact) && RESET_WORDS.test(compact);
}

function validDateParts(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (year < 1000 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > new Date(year, month, 0).getDate()) return false;
  return hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    && second >= 0 && second <= 59;
}

function localDate(year: number, month: number, day: number, hour: number, minute: number, second = 0, millisecond = 0): Date | null {
  if (!validDateParts(year, month, day, hour, minute, second) || millisecond < 0 || millisecond > 999) return null;
  const value = new Date(year, month - 1, day, hour, minute, second, millisecond);
  return value.getFullYear() === year
    && value.getMonth() === month - 1
    && value.getDate() === day
    && value.getHours() === hour
    && value.getMinutes() === minute
    && value.getSeconds() === second
    && value.getMilliseconds() === millisecond
    ? value
    : null;
}

function timezoneDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  suffix: string,
): Date | null {
  if (!validDateParts(year, month, day, hour, minute, second) || millisecond < 0 || millisecond > 999) return null;
  let normalizedSuffix = suffix.toUpperCase();
  if (normalizedSuffix === 'UTC' || normalizedSuffix === 'GMT') normalizedSuffix = 'Z';
  if (normalizedSuffix === 'JST') normalizedSuffix = '+09:00';
  if (normalizedSuffix !== 'Z') {
    const offset = normalizedSuffix.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!offset) return null;
    const offsetHour = Number(offset[2]);
    const offsetMinute = Number(offset[3]);
    // ISO 8601 offsets do not exceed 14:00.
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null;
    normalizedSuffix = `${offset[1]}${offset[2]}:${offset[3]}`;
  }
  const pad = (part: number): string => String(part).padStart(2, '0');
  const timestamp = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}.${String(millisecond).padStart(3, '0')}${normalizedSuffix}`;
  const millis = Date.parse(timestamp);
  return Number.isFinite(millis) ? new Date(millis) : null;
}

/** Hour on a 24-hour clock, or -1 (rejected by validDateParts) when '21:15 PM' makes no sense. */
function hourOfDay(hour: number, meridiem: string | undefined): number {
  if (!meridiem) return hour;
  if (hour > 12) return -1;
  return (hour % 12) + (/^(?:p|午後)/i.test(meridiem) ? 12 : 0);
}

/** The zones that are read, optionally in brackets. 'GMT+9' is not GMT, so a following sign excludes it. */
const ZONE_SUFFIX = '(?:\\s*[(（]?\\s*(z\\b|[+-]\\d{2}:?\\d{2}|(?:UTC|GMT|JST)\\b(?!\\s*[+-]))\\s*[)）]?)?';
const JAPANESE_DATE = new RegExp(`(\\d{4})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日(?:\\s*(午前|午後)?\\s*(\\d{1,2})\\s*[:：]\\s*(\\d{2})${ZONE_SUFFIX})?`, 'i');
const ABSOLUTE_DATE = new RegExp(`(\\d{4})[/.\\-](\\d{1,2})[/.\\-](\\d{1,2})(?:[ T](午前|午後)?\\s*(\\d{1,2}):([0-9]{2})(?::([0-9]{2})(?:\\.([0-9]{1,3}))?)?(?:\\s*([ap])\\.?m\\b\\.?)?${ZONE_SUFFIX})?`, 'i');
/** Zones that are recognized but not converted, whether or not a clock precedes them. */
const OTHER_ZONE = /^\s*[(（]?\s*(?:(?:UTC|GMT|JST|[PMCE][SD]T)\b|[+-]\d)/i;
/** After a clock: any abbreviation ('BST', 'CEST'), 'Pacific Time', or 'America/New_York'. Case matters. */
const ZONE_NAME = /^\s*[(（]?\s*(?:[A-Z]{2,5}\b|(?!Local\b)[A-Z][a-z]+\s+(?:(?:Standard|Daylight|Summer)\s+)?[Tt]ime\b|[A-Z][A-Za-z_]+\/[A-Z])/;

/** 'Reset time (UTC): 2026-07-24 15:00' names the zone ahead of the date. */
const ZONE_BEFORE = /\b(?:UTC|GMT|JST|[PMCE][SD]T)\b/;

/** A clock or time zone right after the parsed part that was not understood: do not guess. */
function unreadClockFollows(rest: string, hasTime: boolean, hasZone: boolean): boolean {
  if (/^\s*(?:z|[+-]|\d|[ap]\.?m\b)/i.test(rest)) return true;
  if (!hasZone && (OTHER_ZONE.test(rest) || (hasTime && ZONE_NAME.test(rest)))) return true;
  return !hasTime && /^.{0,12}?\d{1,2}\s*(?:[:：]\s*\d{2}|時)/.test(rest);
}

function plausibleResetIso(value: Date | null, now: number): string | null {
  if (!value || Number.isNaN(value.getTime()) || value.getTime() < now - MAX_PAST_RESET_MS) return null;
  return value.toISOString();
}

/** Calendar-month semantics, clamped to the target month's final day (Jan 31 + 1 month = Feb 28/29). */
function addCalendarMonths(now: number, amount: number): Date | null {
  if (!Number.isInteger(amount) || amount < 0) return null;
  const value = new Date(now);
  if (Number.isNaN(value.getTime())) return null;
  const originalDay = value.getDate();
  value.setDate(1);
  value.setMonth(value.getMonth() + amount);
  const finalDay = new Date(value.getFullYear(), value.getMonth() + 1, 0).getDate();
  value.setDate(Math.min(originalDay, finalDay));
  return value;
}

const RELATIVE_AMOUNT = '\\d+(?:\\.\\d+)?';
const RELATIVE_UNIT_EN = '(?:months?|mos?|minutes?|mins?|m|hours?|hrs?|h|days?|d)';
const RELATIVE_UNIT_JA = '(?:(?:か|ヶ|箇)?月|分|時間|日)';
const RELATIVE_EN = new RegExp(`(?:in|within)\\s+((?:${RELATIVE_AMOUNT}\\s*${RELATIVE_UNIT_EN}\\b(?:\\s*,\\s*|\\s+and\\s+|\\s*))+)`, 'i');
const RELATIVE_JA_AFTER = new RegExp(`((?:${RELATIVE_AMOUNT}\\s*${RELATIVE_UNIT_JA}\\s*)+)後`);
const RELATIVE_JA_UNTIL = new RegExp(`(?:リセット|更新)\\s*まで\\s*((?:${RELATIVE_AMOUNT}\\s*${RELATIVE_UNIT_JA}\\s*)+)`);
const RELATIVE_PART_EN = new RegExp(`(${RELATIVE_AMOUNT})\\s*(${RELATIVE_UNIT_EN})\\b`, 'gi');
const RELATIVE_PART_JA = new RegExp(`(${RELATIVE_AMOUNT})\\s*(${RELATIVE_UNIT_JA})`, 'g');

/** Larger units rank higher: month > day > hour > minute. */
function relativeUnitRank(unit: string): number {
  if (/^(?:months?|mos?|(?:か|ヶ|箇)?月)$/.test(unit)) return 4;
  if (/^(?:d|days?|日)$/.test(unit)) return 3;
  if (/^(?:h|hrs?|hours?|時間)$/.test(unit)) return 2;
  return 1;
}

/**
 * Every「amount + unit」pair of one contiguous countdown ('4 hr 52 min', '2時間30分後',
 * 'リセットまで 5 時間 20 分'), so the later units are not dropped. A countdown names each unit
 * once, largest first, so a following quantity whose unit is not smaller than the previous one
 * ('in 2 hours 30 days of history') belongs to other text and ends the countdown.
 */
function relativeParts(text: string): Array<[number, string]> | null {
  const english = text.match(RELATIVE_EN);
  const japanese = english ? null : (text.match(RELATIVE_JA_AFTER) ?? text.match(RELATIVE_JA_UNTIL));
  const span = english?.[1] ?? japanese?.[1];
  if (!span) return null;
  const parts: Array<[number, string]> = [];
  for (const part of span.matchAll(english ? RELATIVE_PART_EN : RELATIVE_PART_JA)) {
    const unit = part[2]!.toLowerCase();
    const previous = parts.at(-1);
    if (previous && relativeUnitRank(unit) >= relativeUnitRank(previous[1])) break;
    parts.push([Number(part[1]), unit]);
  }
  return parts.length > 0 ? parts : null;
}

export function parseResetText(text: string, now = Date.now()): string | null {
  if (!hasResetIntent(text)) return null;
  // Grok usage sheet:「2026年7月24日 9:15 にリセット」
  const japanese = text.match(JAPANESE_DATE);
  if (japanese) {
    const matchEnd = (japanese.index ?? 0) + japanese[0].length;
    if (unreadClockFollows(text.slice(matchEnd), japanese[5] != null, japanese[7] != null)) return null;
    if (japanese[7] == null && ZONE_BEFORE.test(text.slice(0, japanese.index))) return null;
    const year = Number(japanese[1]);
    const month = Number(japanese[2]);
    const day = Number(japanese[3]);
    const hour = hourOfDay(Number(japanese[5] ?? 0), japanese[4]);
    const minute = Number(japanese[6] ?? 0);
    const suffix = japanese[7];
    return plausibleResetIso(
      suffix
        ? timezoneDate(year, month, day, hour, minute, 0, 0, suffix)
        : localDate(year, month, day, hour, minute),
      now,
    );
  }
  const absolute = text.match(ABSOLUTE_DATE);
  if (absolute) {
    const matchEnd = (absolute.index ?? 0) + absolute[0].length;
    // Do not silently parse a local prefix when an unsupported/invalid timezone suffix follows.
    if (unreadClockFollows(text.slice(matchEnd), absolute[5] != null, absolute[10] != null)) return null;
    if (absolute[10] == null && ZONE_BEFORE.test(text.slice(0, absolute.index))) return null;
    const year = Number(absolute[1]);
    const month = Number(absolute[2]);
    const day = Number(absolute[3]);
    const hour = hourOfDay(Number(absolute[5] ?? 0), absolute[4] ?? absolute[9]);
    const minute = Number(absolute[6] ?? 0);
    const second = Number(absolute[7] ?? 0);
    const millisecond = Number((absolute[8] ?? '0').padEnd(3, '0'));
    const suffix = absolute[10];
    const value = suffix
      ? timezoneDate(year, month, day, hour, minute, second, millisecond, suffix)
      : localDate(year, month, day, hour, minute, second, millisecond);
    return plausibleResetIso(value, now);
  }
  const parts = relativeParts(text);
  if (parts) {
    const isMonth = (unit: string): boolean => /^(?:months?|mos?|(?:か|ヶ|箇)?月)$/.test(unit);
    if (parts.some(([, unit]) => isMonth(unit))) {
      // Calendar months do not add cleanly to hours/days; leave mixed forms to the raw label.
      return parts.length === 1 ? plausibleResetIso(addCalendarMonths(now, parts[0]![0]), now) : null;
    }
    let offset = 0;
    for (const [amount, unit] of parts) {
      const multiplier = /^(?:m|mins?|minutes?|分)$/.test(unit)
        ? 60_000
        : /^(?:h|hrs?|hours?|時間)$/.test(unit)
          ? 60 * 60_000
          : 24 * 60 * 60_000;
      offset += amount * multiplier;
    }
    return plausibleResetIso(new Date(now + offset), now);
  }
  if (/tomorrow|明日|明天/i.test(text)) {
    // Adding one day would replace an explicit clock with the capture time.
    if (/\d{1,2}\s*(?:[:：]\s*\d{2}|時|[ap]\.?m\b)/i.test(text)) return null;
    return plausibleResetIso(new Date(now + 24 * 60 * 60_000), now);
  }
  return null;
}

export function isResetLabelText(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > 0
    && compact.length <= 180
    && hasResetIntent(compact)
    && RESET_VALUE.test(compact);
}

function collectResetCandidates(scope: Element, exclude: Element, budget: number): Element[] {
  const out: Element[] = [];
  const push = (el: Element): void => {
    if (el !== exclude && out.length < budget) out.push(el);
  };
  const visit = (el: Element, depth: number): void => {
    if (out.length >= budget) return;
    push(el);

    const kidCount = el.children.length;
    const kids: Element[] = [];
    for (let i = 0; i < kidCount; i += 1) kids.push(el.children[i]!);
    kids.sort((left, right) => left.childElementCount - right.childElementCount);
    for (const kid of kids) {
      if (out.length >= budget) return;
      if (kid === exclude) continue;
      if (kid.childElementCount > RESET_HUGE_CHILD) {
        // Shallow only under chat-sized trees (no Array.from on huge lists).
        push(kid);
        const limit = Math.min(kid.children.length, 24);
        for (let i = 0; i < limit; i += 1) {
          push(kid.children[i]!);
          if (out.length >= budget) return;
        }
        continue;
      }
      if (depth >= 10) {
        push(kid);
        continue;
      }
      visit(kid, depth + 1);
    }
  };
  visit(scope, 0);
  return out;
}

/** Closest compact reset label element (Grok:「…にリセット」next to the SuperGrok card). */
export function findResetElement(element: Element): Element | null {
  let scope: Element | null = element.parentElement;
  for (let depth = 0; scope && depth < 6; depth += 1, scope = scope.parentElement) {
    if (scope === document.body || scope === document.documentElement) break;
    const candidates = collectResetCandidates(scope, element, RESET_SCAN_BUDGET)
      .filter((candidate) => isResetLabelText(compactLabelText(candidate)))
      .sort((left, right) => compactLabelText(left).length - compactLabelText(right).length);
    if (candidates[0]) return candidates[0];
  }
  return null;
}

/** Find the closest compact reset label without treating a whole page/card as one anchor. */
export function inferResetAnchor(element: Element): AnchorFingerprint | undefined {
  const found = findResetElement(element);
  return found ? createAnchorFingerprint(found) : undefined;
}

/** Label + ISO time when a nearby reset node can be parsed (used for teach-time live snapshot). */
export function inferResetLive(element: Element, now = Date.now()): { resetAnchor?: AnchorFingerprint; resetLabel: string | null; resetAt: string | null } {
  const found = findResetElement(element);
  if (!found) return { resetLabel: null, resetAt: null };
  const resetLabel = compactLabelText(found).slice(0, 180) || null;
  return {
    resetAnchor: createAnchorFingerprint(found),
    resetLabel,
    resetAt: resetLabel ? parseResetText(resetLabel, now) : null,
  };
}
