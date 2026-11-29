import {
  ANCHOR_ROLE_MAX_LENGTH,
  ANCHOR_SELECTOR_MAX_LENGTH,
  ANCHOR_TAG_NAME_MAX_LENGTH,
  type AnchorFingerprint,
} from '../../shared/schema';
import { BREAKDOWN_LABEL_PATTERN } from './legend';

const MAX_NEARBY_LABEL = 40;
/** An id / aria-label segment longer than this is not used; the structural segment is used instead. */
const MAX_ATTRIBUTE_SEGMENT = 256;
const MAX_SEGMENT_TAG = ANCHOR_TAG_NAME_MAX_LENGTH;
/** Tailwind / utility classes change often on SPAs (Grok/Codex) — do not put them in taught selectors. */
const UTILITY_CLASS = /^(?:!)?(?:sm:|md:|lg:|xl:|2xl:)?(?:flex|inline-flex|inline|block|grid|contents|hidden|items-|justify-|self-|text-|font-|leading-|tracking-|gap-|space-|p[trblxy]?-|m[trblxy]?-|w-|h-|min-|max-|rounded|border|bg-|shadow|opacity|overflow|truncate|tabular|whitespace|col-|row-|grow|shrink|basis-|z-|top-|left-|right-|bottom-|inset-|relative|absolute|fixed|sticky|pointer-|select-|cursor-|transition|duration|ease-|animate-|ring-|outline-|sr-only|not-sr-only)/i;

const MAX_FINGERPRINT_SCAN = 6_000;

function stableText(value: string): string {
  return value.replace(/-?\d+(?:[,.]\d+)?\s*%?/g, '#').replace(/\s+/g, ' ').trim();
}

/**
 * Read compact text without asking the DOM to materialize an element's complete subtree.
 * Metric labels are small; a node that exceeds either budget is deliberately skipped.
 */
function boundedElementText(element: Element, maxChars: number, nodeBudget = 96): string | null {
  const showText = element.ownerDocument.defaultView?.NodeFilter.SHOW_TEXT ?? 4;
  const walker = element.ownerDocument.createTreeWalker(element, showText);
  let text = '';
  let count = 0;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    count += 1;
    if (count > nodeBudget) return null;
    const value = node.nodeValue ?? '';
    // Do not run a full-string regexp over a hostile multi-megabyte text node.
    if (value.length > maxChars * 4) return null;
    text += ` ${value}`;
    if (text.length > maxChars * 4) return null;
    const compact = text.replace(/\s+/g, ' ').trim();
    if (compact.length > maxChars) return null;
    text = compact;
  }
  return text;
}

function escapeCss(value: string): string {
  const cssEscape = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS?.escape;
  if (cssEscape) return cssEscape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character.charCodeAt(0).toString(16)} `);
}

/** A small deterministic hash used only as a local DOM fingerprint. */
export function textFingerprint(value: string): string {
  let hash = 2166136261;
  for (const character of stableText(value).slice(0, 240)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function nearbyText(element: Element): string {
  const own = boundedElementText(element, 240) ?? '';
  const aria = element.getAttribute('aria-label')?.trim() ?? '';
  const parent = element.parentElement ? boundedElementText(element.parentElement, 240) ?? '' : '';
  const value = aria || (parent !== own ? parent : own);
  return value.slice(0, MAX_NEARBY_LABEL);
}

function meaningfulClasses(element: Element): string[] {
  return Array.from(element.classList)
    .filter((name) => Boolean(name) && !UTILITY_CLASS.test(name) && name.length < 48)
    .sort();
}

function combinations(values: string[], size: number): string[][] {
  if (size === 0) return [[]];
  if (values.length < size) return [];
  const result: string[][] = [];
  for (let index = 0; index <= values.length - size; index += 1) {
    for (const rest of combinations(values.slice(index + 1), size - 1)) result.push([values[index], ...rest]);
  }
  return result;
}

function segment(element: Element, root: Document): string {
  const rawTag = element.tagName.toLowerCase();
  if (rawTag.length > MAX_SEGMENT_TAG) {
    // A very long custom-element name would push the selector past the stored bound.
    const children = element.parentElement ? Array.from(element.parentElement.children) : [element];
    return `:nth-child(${Math.max(children.indexOf(element) + 1, 1)})`;
  }
  const tag = rawTag;
  const id = element.getAttribute('id');
  if (id) {
    const idSegment = `${tag}#${escapeCss(id)}`;
    // Long ids/labels fall through to the structural segment so the stored selector stays bounded.
    if (idSegment.length <= MAX_ATTRIBUTE_SEGMENT && root.querySelectorAll(`#${escapeCss(id)}`).length === 1) return idSegment;
  }

  const ariaLabel = element.getAttribute('aria-label');
  if (ariaLabel) {
    const ariaSel = `${tag}[aria-label="${escapeCss(ariaLabel)}"]`;
    try {
      if (ariaSel.length <= MAX_ATTRIBUTE_SEGMENT && root.querySelectorAll(ariaSel).length === 1) return ariaSel;
    } catch {
      /* ignore invalid */
    }
  }

  // Prefer stable semantic classes only — never bake Tailwind utility soup into taught selectors.
  const classes = meaningfulClasses(element);
  const uniqueClassSelector = classes
    .slice(0, 4)
    .flatMap((_, index, values) => combinations(values, index + 1))
    .map((items) => `.${items.map(escapeCss).join('.')}`)
    .find((candidate) => root.querySelectorAll(`${tag}${candidate}`).length === 1);
  if (uniqueClassSelector) {
    const withClass = `${tag}${uniqueClassSelector}`;
    if (root.querySelectorAll(withClass).length === 1) return withClass;
  }

  // Structural fallback (no utility classes) — survives Grok/Codex class churn better.
  const siblings = element.parentElement
    ? Array.from(element.parentElement.children).filter((child) => child.tagName === element.tagName)
    : [];
  const index = siblings.indexOf(element) + 1;
  return `${tag}:nth-of-type(${Math.max(index, 1)})`;
}

/** Build a short, re-selectable CSS path and local fingerprint for a DOM element. */
export function createAnchorFingerprint(element: Element, root: Document = element.ownerDocument): AnchorFingerprint {
  const segments: string[] = [];
  let current: Element | null = element;
  while (current && current !== root.documentElement.parentElement) {
    segments.unshift(segment(current, root));
    const candidate = segments.join(' > ');
    try {
      if (root.querySelectorAll(candidate).length === 1) break;
    } catch {
      /* keep walking */
    }
    current = current.parentElement;
  }
  const selector = segments.join(' > ');
  const tagName = element.tagName.toLowerCase();
  const role = element.getAttribute('role') ?? undefined;
  return {
    // Values beyond the stored schema bounds are left out (fingerprint/label recovery still applies)
    // rather than saved, because an out-of-bounds anchor makes the whole provider unreadable.
    selectors: selector && selector.length <= ANCHOR_SELECTOR_MAX_LENGTH ? [selector] : [],
    tagName: tagName.length <= ANCHOR_TAG_NAME_MAX_LENGTH ? tagName : undefined,
    role: role != null && role.length <= ANCHOR_ROLE_MAX_LENGTH ? role : undefined,
    textFingerprint: textFingerprint(boundedElementText(element, 240) ?? ''),
    nearbyLabel: nearbyText(element),
  };
}

export const selectorForElement = createAnchorFingerprint;
export const buildAnchorFingerprint = createAnchorFingerprint;

export function matchesFingerprint(element: Element, fingerprint: AnchorFingerprint): boolean {
  if (fingerprint.tagName && element.tagName.toLowerCase() !== fingerprint.tagName.toLowerCase()) return false;
  if (fingerprint.role && element.getAttribute('role') !== fingerprint.role) return false;
  if (fingerprint.textFingerprint) {
    const text = boundedElementText(element, 240);
    if (text == null || textFingerprint(text) !== fingerprint.textFingerprint) return false;
  }
  if (fingerprint.nearbyLabel) {
    const label = nearbyText(element);
    if (!stableText(label).includes(stableText(fingerprint.nearbyLabel.slice(0, 20)))) return false;
  }
  return true;
}

function walkElements(root: Document | Element, budget: number, visit: (element: Element) => boolean): void {
  const start = root instanceof Document ? root.body ?? root.documentElement : root;
  if (!start) return;
  const walker = (root instanceof Document ? root : root.ownerDocument).createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
  let count = 0;
  let node: Node | null = walker.currentNode;
  // Include start node
  if (node && node.nodeType === Node.ELEMENT_NODE) {
    if (!visit(node as Element)) return;
    count += 1;
  }
  while (count < budget && (node = walker.nextNode())) {
    if (!visit(node as Element)) return;
    count += 1;
  }
}

export function findByFingerprint(root: Document, fingerprint: AnchorFingerprint): Element | null {
  const candidates: Element[] = [];
  walkElements(root, MAX_FINGERPRINT_SCAN, (element) => {
    if (matchesFingerprint(element, fingerprint)) candidates.push(element);
    return true;
  });
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  // Prefer the most compact match when SPA re-renders leave multiple fingerprint hits.
  return candidates.sort((left, right) => (
    (boundedElementText(left, 240)?.length ?? Number.POSITIVE_INFINITY)
    - (boundedElementText(right, 240)?.length ?? Number.POSITIVE_INFINITY)
  ))[0] ?? null;
}

/**
 * Soft recovery when CSS selectors and exact fingerprints break after SPA re-renders.
 * Matches compact nodes whose stable text still includes the taught label / nearby label.
 */
export function findByLabelHint(
  root: Document | Element,
  hints: Array<string | undefined | null>,
  preferredTag?: string,
  exclude?: ReadonlySet<Element>,
): Element | null {
  const needles = hints
    .map((hint) => stableText((hint ?? '').slice(0, 40)))
    .filter((hint) => hint.length >= 2);
  if (needles.length === 0) return null;
  const hits: Array<{ element: Element; length: number }> = [];
  walkElements(root, MAX_FINGERPRINT_SCAN, (element) => {
    if (exclude?.has(element)) return true;
    if (preferredTag && element.tagName.toLowerCase() !== preferredTag.toLowerCase()) return true;
    const text = boundedElementText(element, 100);
    if (!text) return true;
    const stable = stableText(text);
    if (!needles.some((needle) => stable.includes(needle))) return true;
    // Prefer leaves / shallow nodes that actually look like a metric chip.
    if (element.childElementCount > 6) return true;
    hits.push({ element, length: text.length });
    return true;
  });
  if (hits.length === 0) return null;
  return hits.sort((left, right) => left.length - right.length)[0]?.element ?? null;
}

function scanHeadline(root: Document | Element, exclude?: ReadonlySet<Element>): Element | null {
  const scored: Array<{ el: Element; score: number }> = [];
  walkElements(root, MAX_FINGERPRINT_SCAN, (element) => {
    if (exclude?.has(element)) return true;
    if (element.childElementCount > 8) return true;
    const text = boundedElementText(element, 80);
    if (!text) return true;
    if (!/\d+(?:[.,]\d+)?\s*%/.test(text)) return true;
    let score = 0;
    if (/使用済|使用済み/i.test(text)) score += 100;
    if (/残り|remaining/i.test(text)) score += 80;
    if (/(?:used|usage)\b/i.test(text) && !BREAKDOWN_LABEL_PATTERN.test(text)) score += 60;
    // Demote legend chips under SuperGrok.
    if (BREAKDOWN_LABEL_PATTERN.test(text)) score -= 90;
    if (score <= 0) return true;
    // Prefer compact leaves that own the number.
    score += element.childElementCount === 0 ? 20 : Math.max(0, 10 - element.childElementCount);
    score -= Math.min(text.length, 40);
    scored.push({ el: element, score });
    return true;
  });
  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    return scored[0]!.el;
  }
  const used = findByLabelHint(root, ['使用済', '使用済み'], undefined, exclude);
  if (used) return used;
  const remaining = findByLabelHint(root, ['残り', 'remaining'], undefined, exclude);
  if (remaining) return remaining;
  return findByLabelHint(root, ['used', 'usage'], undefined, exclude);
}

/**
 * Find a container near where the taught metric used to live, by locating any element whose
 * text still contains the taught label / nearby label and walking a few ancestors up. Bounded
 * so a page redesign or hostile page can't have an arbitrary unrelated node picked up as
 * "the headline" from anywhere in the document (see findUsageHeadline).
 */
function findAnchorContainer(root: Document | Element, hints: Array<string | undefined | null>): Element | null {
  const needles = hints
    .map((hint) => stableText((hint ?? '').slice(0, 40)))
    .filter((hint) => hint.length >= 2);
  if (needles.length === 0) return null;
  let match: Element | null = null;
  walkElements(root, MAX_FINGERPRINT_SCAN, (element) => {
    if (match) return false;
    const text = boundedElementText(element, 200);
    if (!text) return true;
    const stable = stableText(text);
    if (!needles.some((needle) => stable.includes(needle))) return true;
    match = element;
    return false;
  });
  if (!match) return null;
  let container: Element = match;
  for (let depth = 0; depth < 4 && container.parentElement; depth += 1) {
    container = container.parentElement;
  }
  return container;
}

/**
 * Last-resort recovery for usage dashboards (Grok SuperGrok card, etc.):
 * pick a compact node that looks like a page total ("52% 使用済" / "85% 残り").
 * Prefer nodes that carry both a percent and the summary word (not bare "使用済" labels).
 *
 * When `nearHints` (the taught metric's label / nearby label) resolves to a still-present
 * anchor container, scan that bounded subtree first so an unrelated or attacker-controlled
 * node elsewhere on the page isn't preferred over one actually near where the metric lived.
 * Falls back to a full-document scan when no such container can be found (unchanged behavior).
 */
export function findUsageHeadline(
  root: Document,
  exclude?: ReadonlySet<Element>,
  nearHints?: Array<string | undefined | null>,
): Element | null {
  if (nearHints && nearHints.length > 0) {
    const container = findAnchorContainer(root, nearHints);
    if (container) {
      const scoped = scanHeadline(container, exclude);
      if (scoped) return scoped;
    }
  }
  return scanHeadline(root, exclude);
}

export function buildCssPath(element: Element, root: Document = element.ownerDocument): string {
  return createAnchorFingerprint(element, root).selectors[0] ?? '';
}

export const fingerprintElement = createAnchorFingerprint;
