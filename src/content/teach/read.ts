import { HEADLINE_FALLBACK_SIGNAL, HEADLINE_FALLBACK_WARNING } from '../../shared/schema';
import type { AnchorFingerprint, NormalizedMetric, NormalizedSnapshot, ProviderConfig, TaughtMetric } from '../../shared/schema';
import { diagLog } from '../../shared/perf';
import { urlForLog } from '../../shared/url';
import { extractValue, type ExtractedValue } from './extract';
import { BREAKDOWN_LABEL_PATTERN } from './legend';
import { findByFingerprint, findByLabelHint, findUsageHeadline } from './selector';
import { parseResetText } from './reset';

export function resolveTaughtElement(document: Document, metric: TaughtMetric): Element | null {
  const anchor = metric.valueAnchor;
  if (!anchor) return null;
  for (const selector of anchor.selectors) {
    try {
      const element = document.querySelector(selector);
      if (element && extractValue(element).value != null) return element;
    } catch {
      // A stale selector is expected after a page redesign; try the fingerprint below.
    }
  }
  const byFingerprint = findByFingerprint(document, anchor);
  if (byFingerprint && extractValue(byFingerprint).value != null) return byFingerprint;
  // Soft recovery: SPA class churn (Grok Tailwind) often breaks selectors; label text is stabler.
  const byLabel = findByLabelHint(document, [metric.label, anchor.nearbyLabel, metric.windowLabel], anchor.tagName)
    ?? findByLabelHint(document, [metric.label, anchor.nearbyLabel, metric.windowLabel]);
  if (byLabel && extractValue(byLabel).value != null) return byLabel;
  return byFingerprint ?? byLabel;
}

function resolvePath(document: Document, metric: TaughtMetric): {
  element: Element | null;
  path: 'selector' | 'fingerprint' | 'label' | 'none';
} {
  const anchor = metric.valueAnchor;
  if (!anchor) return { element: null, path: 'none' };
  for (const selector of anchor.selectors) {
    try {
      const element = document.querySelector(selector);
      if (element && extractValue(element).value != null) return { element, path: 'selector' };
    } catch {
      /* stale */
    }
  }
  const byFingerprint = findByFingerprint(document, anchor);
  if (byFingerprint && extractValue(byFingerprint).value != null) {
    return { element: byFingerprint, path: 'fingerprint' };
  }
  const byLabel = findByLabelHint(document, [metric.label, anchor.nearbyLabel, metric.windowLabel], anchor.tagName)
    ?? findByLabelHint(document, [metric.label, anchor.nearbyLabel, metric.windowLabel]);
  if (byLabel && extractValue(byLabel).value != null) return { element: byLabel, path: 'label' };
  // Last resort: an element was found but carries no readable value. Report which lookup produced
  // it — calling a label hit 'fingerprint' here made read failures unreadable in diagnostics.
  if (byFingerprint) return { element: byFingerprint, path: 'fingerprint' };
  if (byLabel) return { element: byLabel, path: 'label' };
  return { element: null, path: 'none' };
}

export function resolveAnchor(document: Document, anchor: AnchorFingerprint): Element | null {
  for (const selector of anchor.selectors) {
    try {
      const element = document.querySelector(selector);
      if (element) return element;
    } catch {
      // Fall back to the fingerprint when a selector no longer parses or matches.
    }
  }
  return findByFingerprint(document, anchor);
}

/** Longest identity text we pass on — the account chip can be wrapped in a whole card. */
const MAX_ANCHOR_TEXT = 200;

/**
 * Text behind an anchor, used for the account identity of multi-account providers.
 * Returned to the background worker for hashing only — the caller must not store it.
 */
export function readAnchorText(document: Document, anchor: AnchorFingerprint): string | null {
  const element = resolveAnchor(document, anchor);
  const text = element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  return text.length > 0 ? text.slice(0, MAX_ANCHOR_TEXT) : null;
}

function looksLikeBreakdownChip(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim();
  return /\d+(?:[.,]\d+)?\s*%/.test(compact)
    && BREAKDOWN_LABEL_PATTERN.test(compact);
}

function labelLooksLikeBreakdown(label: string): boolean {
  return BREAKDOWN_LABEL_PATTERN.test(label);
}

function normalizedValues(metric: TaughtMetric, extracted: ExtractedValue, headlineFallback: boolean): Pick<NormalizedMetric, 'used' | 'remaining' | 'total'> {
  const value = extracted.value;
  const total = extracted.total ?? (metric.unit === 'percent' || extracted.unit === 'percent' ? 100 : null);
  if (headlineFallback) {
    // Page totals like「52% 使用済」should surface as used%, not the old broken legend label semantics.
    if (extracted.semanticSignals.includes('used') || /使用済|使用済み|used/i.test(extracted.evidence)) {
      return { used: extracted.used ?? value, remaining: null, total };
    }
    if (extracted.semanticSignals.includes('remaining') || /残り|remaining/i.test(extracted.evidence)) {
      return { used: null, remaining: extracted.remaining ?? value, total };
    }
  }
  const interpretation = metric.interpretation ?? 'unknown';
  if (interpretation === 'used_percent' || interpretation === 'used_total') return { used: extracted.used ?? value, remaining: null, total };
  if (interpretation === 'remaining_percent' || interpretation === 'remaining_total') return { used: null, remaining: extracted.remaining ?? value, total };
  // Older pickers saved ratios without a "used" label as absolute values.
  if (interpretation === 'absolute_value' && !extracted.semanticSignals.includes('used-total')) return { used: null, remaining: value, total };
  return { used: extracted.used, remaining: extracted.remaining ?? (metric.unit === 'percent' && extracted.used == null ? value : null), total };
}

export function readTaught(document: Document, provider: ProviderConfig, now = Date.now()): NormalizedSnapshot {
  const metrics: NormalizedMetric[] = [];
  const missing: string[] = [];
  let usedHeadlineFallback = false;
  const taughtList = provider.metrics.filter((metric) => metric.enabled && metric.valueAnchor);
  // Multiple taught metrics can independently fall back to the page headline; without this,
  // they would all collapse onto the same node (e.g. Claude's session/weekly/model meters).
  const usedHeadlineElements = new Set<Element>();
  diagLog('read.start', {
    providerId: provider.id,
    taughtCount: taughtList.length,
    href: typeof location !== 'undefined' ? urlForLog(location.href) : '',
    bodyChildren: document.body?.childElementCount ?? 0,
  });
  // Reserve direct hits before recovery, regardless of teaching order. A wrapper
  // around an occupied value can otherwise win the same headline search.
  const readings = taughtList.map((taught) => ({ taught, resolved: resolvePath(document, taught) }));
  function reserve(element: Element | null): void {
    while (element && !usedHeadlineElements.has(element)) {
      usedHeadlineElements.add(element);
      element = element.parentElement;
    }
  }
  for (const { resolved } of readings) if (resolved.path === 'selector') reserve(resolved.element);
  for (const { taught, resolved } of readings) {
    let element = resolved.element;
    if (element && resolved.path !== 'selector' && usedHeadlineElements.has(element)) element = null;
    let resolveVia: 'selector' | 'fingerprint' | 'label' | 'headline' | 'none' = resolved.path;
    let headlineFallback = false;
    let extracted = element ? extractValue(element) : null;
    // A live taught selector is the user's explicit choice, including a deliberately selected
    // breakdown chip. Once that selector is stale, headline recovery remains available for a
    // missing value or a breakdown-like soft recovery; a valid non-breakdown recovery is kept.
    const preferHeadline = !element
      || extracted?.value == null
      || (resolved.path !== 'selector' && extracted != null && looksLikeBreakdownChip(extracted.evidence));
    if (preferHeadline) {
      // Legend chips (Grok Build / チャット / API) are not the SuperGrok total the user wants.
      const headline = findUsageHeadline(document, usedHeadlineElements, [taught.label, taught.windowLabel, taught.valueAnchor?.nearbyLabel]);
      if (headline) {
        const headlineExtracted = extractValue(headline);
        if (headlineExtracted.value != null) {
          element = headline;
          extracted = headlineExtracted;
          headlineFallback = true;
          resolveVia = 'headline';
        }
      }
    }
    diagLog('read.metric', {
      labelLen: taught.label.length,
      labelIsBreakdown: labelLooksLikeBreakdown(taught.label),
      resolveVia,
      preferHeadline,
      valuePresent: extracted?.value != null,
      unit: extracted?.unit ?? null,
      hasPercent: extracted ? /%/.test(extracted.evidence) : false,
      hasUsedWord: extracted ? /使用済|使用済み|used/i.test(extracted.evidence) : false,
      evidenceLen: extracted?.evidence.length ?? 0,
      selectorCount: taught.valueAnchor?.selectors.length ?? 0,
    });
    if (!element || !extracted || extracted.value == null
        || (taught.unit === 'percent' && extracted.semanticSignals.includes('used-total'))
        || (taught.unit !== 'custom' && extracted.unit !== 'custom' && extracted.unit !== taught.unit)) {
      missing.push(taught.label);
      continue;
    }
    reserve(element);
    if (headlineFallback) usedHeadlineFallback = true;
    const values = normalizedValues(taught, extracted, headlineFallback);
    const unit = taught.unit === 'custom' ? extracted.unit : taught.unit;
    const resetElement = taught.resetAnchor ? resolveAnchor(document, taught.resetAnchor) : null;
    const resetLabel = resetElement?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 180) ?? null;
    const displayLabel = headlineFallback
      ? (extracted.evidence.replace(/\s+/g, ' ').trim().slice(0, 40) || taught.label)
      : taught.label;
    metrics.push({
      id: taught.metricId,
      label: displayLabel,
      kind: taught.kind,
      unit,
      window: { id: taught.metricId, label: taught.windowLabel ?? displayLabel },
      ...values,
      resetAt: resetLabel ? parseResetText(resetLabel, now) : null,
      resetLabel,
      confidence: headlineFallback ? 'heuristic' : 'taught',
      evidence: {
        value: extracted.evidence,
        label: displayLabel,
        reset: resetLabel,
        semanticSignals: headlineFallback
          ? [...extracted.semanticSignals, HEADLINE_FALLBACK_SIGNAL]
          : extracted.semanticSignals,
      },
    });
  }
  const capturedAt = new Date(now).toISOString();
  const warningParts: string[] = [];
  // Bounded: a reason longer than the snapshot schema allows would discard the readable values too.
  const missingLabels = missing.slice(0, 10).map((label) => label.slice(0, 80)).join(', ')
    + (missing.length > 10 ? ` and ${missing.length - 10} more` : '');
  if (missing.length) {
    warningParts.push(`Re-teach needed for: ${missingLabels}. Open the registered usage URL so the values are visible on the page.`);
  }
  if (usedHeadlineFallback) {
    warningParts.push(HEADLINE_FALLBACK_WARNING);
  }
  const status = metrics.length > 0 ? (missing.length || usedHeadlineFallback ? 'warning' : 'ok') : 'no_data';
  diagLog('read.done', {
    providerId: provider.id,
    status,
    metricCount: metrics.length,
    missingCount: missing.length,
    usedHeadlineFallback,
  });
  return {
    providerId: provider.id,
    displayName: provider.displayName,
    capturedAt,
    source: 'user_taught',
    status,
    metrics,
    warningReason: warningParts.length ? warningParts.join(' ') : null,
    lastFailureReason: metrics.length > 0 && missing.length
      ? `Unable to read: ${missingLabels}. Open the usage sheet first (registered URL), then Refresh.`
      : null,
  };
}

export const detectTaughtUsage = readTaught;
export const readTaughtMetrics = readTaught;
