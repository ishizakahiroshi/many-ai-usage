import type { RuntimeMessage, PickerMode, ProviderContext } from '../shared/messages';
import { hashAccountKey } from '../shared/account';
import { tabCookieStoreId, tabCreateProperties } from '../shared/containers';
import {
  HEADLINE_FALLBACK_SIGNAL,
  HEADLINE_FALLBACK_WARNING,
  isStale,
  makeRuntimeState,
  NEEDS_TEACHING_FAILURE_THRESHOLD,
  PROVIDER_COLLECTION_MAX_LENGTH,
  PROVIDER_ID_MAX_LENGTH,
  safeParseAccountAnchor,
  safeParseAnchor,
  safeParseProvider,
  safeParseRemoteProvider,
  safeParseSnapshot,
  safeParseTaughtMetric,
  type MetricUnit,
  type NormalizedMetric,
  type NormalizedSnapshot,
  type ProviderConfig,
  type ProviderRuntimeState,
  type TaughtMetric,
} from '../shared/schema';
import {
  applyStarterProviders,
  deleteProvider,
  clearSnapshot,
  getAccountSalt,
  getDashboard,
  getProvider,
  getProviders,
  getRuntimeState,
  getSnapshot,
  initializeStorage,
  reorderProviders,
  setRuntimeState,
  setSnapshot,
  upsertProvider,
} from '../shared/storage';
import { diagLog, obsLog, perfLog, perfNow } from '../shared/perf';
import { matchesProviderUrl, originPattern, urlForLog } from '../shared/url';

type PendingRefresh = {
  requestId: string;
  tabId: number;
  /** Keep a popup-open refresh from activating or navigating a visible tab in the foreground. */
  background: boolean;
  /** A tab opened only to obtain a popup snapshot; close it once capture finishes. */
  temporary: boolean;
  completion: Promise<void>;
  complete: () => void;
};

const pendingRefreshes = new Map<string, PendingRefresh>();
let refreshSequence = 0;
export type LiveMetricRead = {
  value: number;
  used: number | null;
  remaining: number | null;
  total: number | null;
  unit: MetricUnit;
  evidence: string;
  semanticSignals: string[];
  resetLabel?: string | null;
  resetAt?: string | null;
};
type TeachSession = {
  providerId: string;
  returnTabId?: number;
  metricId?: string;
  pickerMode: PickerMode;
  /** True when teach opened a fresh tab — close it on Done/Cancel. False when reusing the user's tab. */
  closeTabOnExit: boolean;
  metrics: TaughtMetric[];
  liveReads: Record<string, LiveMetricRead>;
  /** Teaching only the account identity is a complete session — Done must not require a metric. */
  accountSaved: boolean;
};

const pendingPickers = new Map<number, Omit<TeachSession, 'metrics' | 'liveReads' | 'accountSaved'>>();
const teachSessions = new Map<number, TeachSession>();
const injectionInFlight = new Set<string>();

// The worker is stopped after ~30 s idle and module globals are lost with it, so every staged
// teach session is mirrored to storage.session (memory-only, not readable by content scripts)
// and restored on demand. Browsers without storage.session keep the in-memory behaviour.
const TEACH_SESSION_KEY_PREFIX = 'teachSession:';
const pickerModes: readonly PickerMode[] = ['metrics', 'reset', 'account'];

function teachSessionKey(tabId: number): string {
  return `${TEACH_SESSION_KEY_PREFIX}${tabId}`;
}

function sessionArea(): chrome.storage.StorageArea | null {
  return (chrome.storage as { session?: chrome.storage.StorageArea } | undefined)?.session ?? null;
}

async function setTeachSession(tabId: number, session: TeachSession): Promise<void> {
  teachSessions.set(tabId, session);
  const area = sessionArea();
  if (!area) return;
  try {
    await area.set({ [teachSessionKey(tabId)]: session });
  } catch {
    /* in-memory copy still works while the worker is alive */
  }
}

async function deleteTeachSession(tabId: number): Promise<void> {
  teachSessions.delete(tabId);
  const area = sessionArea();
  if (!area) return;
  try {
    await area.remove(teachSessionKey(tabId));
  } catch {
    /* nothing to clean up */
  }
}

function restoredTeachSession(value: unknown): TeachSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!validBoundedId(raw.providerId)) return null;
  if (!pickerModes.includes(raw.pickerMode as PickerMode)) return null;
  if (typeof raw.closeTabOnExit !== 'boolean' || typeof raw.accountSaved !== 'boolean') return null;
  if (raw.returnTabId != null && typeof raw.returnTabId !== 'number') return null;
  if (raw.metricId != null && !validBoundedId(raw.metricId)) return null;
  if (!Array.isArray(raw.metrics)) return null;
  const metrics = raw.metrics.map(safeParseTaughtMetric);
  if (metrics.some((metric) => metric == null)) return null;
  const liveReads = raw.liveReads && typeof raw.liveReads === 'object' && !Array.isArray(raw.liveReads)
    ? raw.liveReads as Record<string, LiveMetricRead>
    : {};
  return {
    providerId: raw.providerId,
    returnTabId: typeof raw.returnTabId === 'number' ? raw.returnTabId : undefined,
    metricId: typeof raw.metricId === 'string' ? raw.metricId : undefined,
    pickerMode: raw.pickerMode as PickerMode,
    closeTabOnExit: raw.closeTabOnExit,
    metrics: metrics as TaughtMetric[],
    liveReads,
    accountSaved: raw.accountSaved,
  };
}

/** In-memory session, or the copy from storage.session after the worker was restarted. */
async function loadTeachSession(tabId: number): Promise<TeachSession | undefined> {
  const live = teachSessions.get(tabId);
  if (live) return live;
  const area = sessionArea();
  if (!area) return undefined;
  try {
    const key = teachSessionKey(tabId);
    const stored = restoredTeachSession((await area.get(key))[key]);
    if (!stored) return undefined;
    // Another handler may have restored it while this read was in flight.
    const current = teachSessions.get(tabId);
    if (current) return current;
    teachSessions.set(tabId, stored);
    return stored;
  } catch {
    return undefined;
  }
}

/**
 * Every provider registered for a URL, best match first.
 *
 * More than one entry means the same service is registered with several accounts. When the
 * browser reports a container for the tab (Firefox), providers pinned to that container come
 * first and providers pinned elsewhere drop out entirely; unpinned providers stay eligible so
 * single-account setups are unaffected.
 */
async function providersForUrl(url: string, cookieStoreId?: string): Promise<ProviderConfig[]> {
  const matched = (await getProviders()).filter((provider) => matchesProviderUrl(provider, url));
  if (!cookieStoreId) return matched;
  const pinned = matched.filter((provider) => provider.cookieStoreId === cookieStoreId);
  const unpinned = matched.filter((provider) => !provider.cookieStoreId);
  return [...pinned, ...unpinned];
}

/** A container-pinned provider must not be read from a tab in another container. */
function matchesProviderContainer(provider: ProviderConfig, tab: chrome.tabs.Tab): boolean {
  if (!provider.cookieStoreId) return true;
  const id = tabCookieStoreId(tab);
  // Chrome never reports a store id — pinning is inert there rather than excluding every tab.
  return id == null || id === provider.cookieStoreId;
}

async function hasPermission(provider: ProviderConfig): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: [originPattern(provider.url)] });
  } catch {
    return false;
  }
}

async function refreshStateForPermission(provider: ProviderConfig): Promise<void> {
  const state = await getRuntimeState(provider.id);
  const allowed = await hasPermission(provider);
  if (!allowed) {
    if (state.status !== 'needs_permission') await setRuntimeState({ ...state, status: 'needs_permission', errorLabel: 'Host permission is required to read this page.' });
    return;
  }
  if (state.status !== 'needs_permission') return;
  const snapshot = await getSnapshot(provider.id);
  await setRuntimeState({ ...state, status: snapshot ? 'ok' : 'never_seen', errorLabel: null });
}

async function updateFromSnapshot(providerId: string, snapshot: import('../shared/schema').NormalizedSnapshot): Promise<void> {
  const provider = await getProvider(providerId);
  if (!provider) return;
  const previous = await getSnapshot(providerId);
  const state = await getRuntimeState(providerId);
  // Grok (and similar): Done saves live click values, then CAPTURE_NOW often runs after the
  // usage sheet unmounts / navigates away and returns metrics:[]. Never wipe a good snapshot.
  const incomingEmpty = snapshot.metrics.length === 0;
  const previousHasData = (previous?.metrics.length ?? 0) > 0;
  // A provider switched to a page tile has no values to protect: its tile replaces them.
  if (incomingEmpty && previousHasData && provider.mode === 'taught') {
    const consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
    const status = consecutiveFailures >= NEEDS_TEACHING_FAILURE_THRESHOLD ? 'needs_teaching' as const : 'warning' as const;
    diagLog('bg.snapshot.keep-previous', {
      providerId,
      previousMetrics: previous!.metrics.length,
      consecutiveFailures,
      status,
      incomingStatus: snapshot.status,
    });
    await setRuntimeState({
      ...state,
      lastAttemptAt: snapshot.capturedAt,
      lastFailureAt: snapshot.capturedAt,
      status,
      stale: false,
      confidence: state.confidence === 'none' ? 'taught' : state.confidence,
      retryAfter: null,
      pageBinding: 'bound',
      errorLabel: snapshot.warningReason
        ?? snapshot.lastFailureReason
        ?? 'Could not re-read the usage page; keeping the last known values. Open the registered usage URL and Refresh.',
      consecutiveFailures,
      // Keep lastSuccessAt / evidenceSummary from the successful teach/capture.
    });
    return;
  }

  await setSnapshot(snapshot);
  const confidence = snapshot.source === 'dom' ? 'heuristic' : snapshot.source === 'user_taught' ? 'taught' : 'none';
  const taughtReadFailed = provider.mode === 'taught' && (snapshot.metrics.length === 0 || snapshot.lastFailureReason != null);
  const consecutiveFailures = taughtReadFailed ? (state.consecutiveFailures ?? 0) + 1 : 0;
  const status = taughtReadFailed && consecutiveFailures >= NEEDS_TEACHING_FAILURE_THRESHOLD
    ? 'needs_teaching' as const
    : snapshot.status === 'warning' || taughtReadFailed
      ? 'warning' as const
      : snapshot.status === 'no_data'
        ? 'error' as const
        : 'ok' as const;
  diagLog('bg.snapshot.write', {
    providerId,
    metrics: snapshot.metrics.length,
    status,
    taughtReadFailed,
  });
  const next: ProviderRuntimeState = {
    ...state,
    lastAttemptAt: snapshot.capturedAt,
    lastSuccessAt: taughtReadFailed ? state.lastSuccessAt : snapshot.capturedAt,
    lastFailureAt: taughtReadFailed ? snapshot.capturedAt : null,
    status,
    stale: false,
    confidence,
    evidenceSummary: snapshot.metrics.flatMap((metric) => [metric.evidence.value, ...metric.evidence.semanticSignals]).slice(0, 8),
    retryAfter: null,
    pageBinding: 'bound',
    errorLabel: snapshot.warningReason,
    consecutiveFailures,
  };
  await setRuntimeState(next);
}

async function updateFailure(providerId: string, reason: string, expectedRequestId?: string): Promise<void> {
  const provider = await getProvider(providerId);
  const state = await getRuntimeState(providerId);
  const now = new Date().toISOString();
  if (!provider) return;
  // The page was not read here (signed out, other account, timeout, closed tab), so this says
  // nothing about the taught anchors: only updateFromSnapshot counts towards needs_teaching.
  const status = state.status === 'needs_teaching' ? state.status : 'error' as const;
  if (expectedRequestId && pendingRefreshes.get(providerId)?.requestId !== expectedRequestId) return;
  await setRuntimeState({
    ...state,
    lastAttemptAt: now,
    lastFailureAt: now,
    status,
    errorLabel: reason,
    pageBinding: 'stale',
  });
}

function retireRefresh(pending: PendingRefresh): void {
  pending.complete();
  if (pending.temporary) {
    void chrome.tabs.remove(pending.tabId).catch(() => {
      // The user may have closed the background tab while it was loading.
    });
  }
}

function beginRefresh(providerId: string, tabId: number, background: boolean, temporary: boolean): PendingRefresh {
  const current = pendingRefreshes.get(providerId);
  if (current?.tabId === tabId) return current;
  if (current) {
    pendingRefreshes.delete(providerId);
    retireRefresh(current);
  }
  let complete = () => {};
  const completion = new Promise<void>((resolve) => { complete = resolve; });
  refreshSequence += 1;
  const requestId = `refresh-${Date.now().toString(36)}-${refreshSequence.toString(36)}`;
  const pending = { requestId, tabId, background, temporary, completion, complete };
  pendingRefreshes.set(providerId, pending);
  return pending;
}

function finishRefresh(providerId: string, requestId?: string, tabId?: number): boolean {
  const pending = pendingRefreshes.get(providerId);
  if (!pending) return false;
  if (requestId && pending.requestId !== requestId) return false;
  if (tabId != null && pending.tabId !== tabId) return false;
  pendingRefreshes.delete(providerId);
  retireRefresh(pending);
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function contentScriptReady(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return true;
  } catch {
    return false;
  }
}

async function ensureContentScript(tabId: number): Promise<boolean> {
  if (await contentScriptReady(tabId)) return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (await contentScriptReady(tabId)) return true;
      await delay(40 * (attempt + 1));
    }
    return false;
  } catch {
    return false;
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 12_000): Promise<chrome.tabs.Tab | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return tab;
    } catch {
      return null;
    }
    await delay(120);
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

/**
 * Grok (and similar) only put usage numbers in the DOM when the registered entry URL is open
 * (e.g. ?_s=usage). Capturing on plain grok.com chat yields "not read" / re-teach forever.
 */
async function ensureTabOnProviderUsage(provider: ProviderConfig, tabId: number, background = false): Promise<boolean> {
  try {
    let tab = await chrome.tabs.get(tabId);
    if (isUsageViewOpen(provider, tab.url)) {
      await delay(350);
      return true;
    }
    obsLog('bg.capture.navigate-usage', {
      tabId,
      providerId: provider.id,
      from: tab.url ? urlForLog(tab.url) : null,
      to: urlForLog(provider.url),
    });
    await chrome.tabs.update(tabId, { url: provider.url, active: !background, autoDiscardable: false });
    tab = (await waitForTabComplete(tabId)) ?? tab;
    // Usage sheets are often SPA-mounted after 'complete'.
    await delay(1_000);
    // A server-side redirect to another page on the same origin (e.g. /chat) still satisfies the
    // broad urlMatch, so completion must use the narrow entry check the non-navigating path uses.
    // Otherwise a redirect turns an ordinary page into a capture target.
    if (isOnProviderUsageEntry(provider, tab.url)) return true;
    obsLog('bg.capture.navigate-usage.off-entry', {
      tabId,
      providerId: provider.id,
      landed: tab.url ? urlForLog(tab.url) : null,
    });
    return false;
  } catch {
    return false;
  }
}

/**
 * Inject a capture only when the tab is already on the provider's registered usage entry.
 * Navigation is reserved for explicit user actions (Refresh / Teach); a broad urlMatch such
 * as chatgpt.com/* must never turn an ordinary chat/history tab into the usage page.
 */
async function injectCapture(
  tabId: number,
  provider: ProviderConfig,
  force = false,
  background = false,
  navigateToUsage = false,
  requestId?: string,
): Promise<boolean> {
  const key = `${tabId}:${provider.id}`;
  if (injectionInFlight.has(key)) return false;
  injectionInFlight.add(key);
  try {
    if (!(await hasPermission(provider))) return false;
    if (navigateToUsage) {
      if (!(await ensureTabOnProviderUsage(provider, tabId, background))) return false;
    } else {
      const tab = await chrome.tabs.get(tabId);
      if (!isOnProviderUsageEntry(provider, tab.url)) return false;
    }
    // Re-executing content.js creates a new isolate that used to delete the open picker host.
    if (!(await ensureContentScript(tabId))) {
      if (force) throw new Error('This page could not be read. Check that it loads in the browser, then refresh.');
      return false;
    }
    if (force) {
      await delay(250);
      // Pin the capture: without providerId a refresh of the second account on a shared URL
      // used to be written into the first entry the content script happened to resolve.
      await chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_NOW', providerId: provider.id, requestId });
    }
    return true;
  } catch (error) {
    if (force) {
      await updateFailure(provider.id, error instanceof Error ? error.message : 'Unable to inject content script', requestId);
      finishRefresh(provider.id, requestId, tabId);
    }
    return false;
  } finally {
    injectionInFlight.delete(key);
  }
}

async function sendStartPicker(tabId: number, providerId: string, metricId: string | undefined, pickerMode: PickerMode): Promise<boolean> {
  // Grok/Codex SPAs often need several inject+message attempts before the listener is live.
  for (let attempt = 0; attempt < 14; attempt += 1) {
    if (!(await ensureContentScript(tabId))) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      } catch {
        /* restricted page or missing host permission */
      }
      await delay(60 * (attempt + 1));
      continue;
    }
    try {
      const response = await chrome.tabs.sendMessage(tabId, {
        type: 'START_PICKER',
        providerId,
        metricId,
        pickerMode,
      }) as { ok?: boolean; pickerActive?: boolean } | undefined;
      if (response?.ok !== false) {
        obsLog('bg.teach.message-ok', { tabId, providerId, attempt, pickerActive: Boolean(response?.pickerActive) });
        return true;
      }
    } catch {
      // Force a fresh isolate next loop (previous inject may have died on SPA navigation).
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      } catch {
        /* ignore */
      }
      await delay(70 * (attempt + 1));
    }
  }
  return false;
}

/** Arm session + deliver START_PICKER. Only clears pending on success so SPA complete can retry. */
async function activatePickerOnTab(
  tabId: number,
  provider: ProviderConfig,
  pending: Omit<TeachSession, 'metrics' | 'liveReads' | 'accountSaved'>,
): Promise<boolean> {
  await setTeachSession(tabId, {
    providerId: provider.id,
    returnTabId: pending.returnTabId,
    metricId: pending.metricId,
    pickerMode: pending.pickerMode,
    closeTabOnExit: pending.closeTabOnExit,
    metrics: [],
    liveReads: {},
    accountSaved: false,
  });
  obsLog('bg.teach.start-picker', {
    tabId,
    providerId: provider.id,
    closeTabOnExit: pending.closeTabOnExit,
  });
  const started = await sendStartPicker(tabId, provider.id, pending.metricId, pending.pickerMode);
  if (started) {
    pendingPickers.delete(tabId);
    return true;
  }
  obsLog('bg.teach.start-picker-failed', { tabId, providerId: provider.id });
  await deleteTeachSession(tabId);
  return false;
}

/**
 * False when the page no longer has a picker (reloaded or navigated away without Done / Cancel).
 * The content script is injected on demand, so no answer at all also means no picker. A reply
 * without the flag is treated as open, so a staged session is never dropped on a guess.
 */
async function pickerStillOpen(tabId: number): Promise<boolean> {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'PING' }) as { pickerActive?: unknown } | undefined;
    return reply?.pickerActive !== false;
  } catch {
    return false;
  }
}

async function handleProviderTabReady(tabId: number, currentUrl: string, cookieStoreId?: string): Promise<void> {
  const providers = await providersForUrl(currentUrl, cookieStoreId);
  for (const provider of providers) {
    const pendingPicker = pendingPickers.get(tabId);
    // An open teach session must not be disturbed by later complete/SPA events. A session whose
    // picker is gone is dropped instead: it is kept in storage.session, so leaving it would stop
    // this tab from capturing for the rest of the browser session.
    if (!pendingPicker) {
      const session = await loadTeachSession(tabId);
      if (session) {
        if (await pickerStillOpen(tabId)) continue;
        obsLog('bg.teach.orphan-session', { tabId, providerId: session.providerId });
        await deleteTeachSession(tabId);
      }
    }
    // Prefer starting the picker before heavy capture so the teach UI is not delayed/hidden.
    if (pendingPicker?.providerId === provider.id) {
      await activatePickerOnTab(tabId, provider, pendingPicker);
    } else {
      const pending = pendingRefreshes.get(provider.id);
      await injectCapture(tabId, provider, pending?.tabId === tabId, pending?.background ?? false, false, pending?.requestId);
    }
    // A forced refresh completes only when its content script returns a result.  Dropping the
    // pending entry here would make a popup believe that navigation itself was fresh data.
  }
}

async function findMatchingTab(provider: ProviderConfig): Promise<chrome.tabs.Tab | null> {
  const matching = (await chrome.tabs.query({})).filter((tab) => tab.id != null
    && tab.url
    && matchesProviderUrl(provider, tab.url)
    && matchesProviderContainer(provider, tab));
  // urlMatch can cover the whole site. Take the tab that already shows the usage page, so an
  // explicit refresh does not navigate a chat tab away while the usage page is open next to it.
  return matching.find((tab) => isUsageViewOpen(provider, tab.url))
    ?? matching.find((tab) => isOnProviderUsageEntry(provider, tab.url))
    ?? matching[0]
    ?? null;
}

async function refreshProvider(providerId: string, background = false): Promise<{
  started: boolean;
  tabId?: number;
  requestId?: string;
  completion?: Promise<void>;
}> {
  const provider = await getProvider(providerId);
  if (!provider) return { started: false };
  if (!(await hasPermission(provider))) {
    // Access can be withdrawn in the browser's own settings; nothing would ever answer the refresh.
    await refreshStateForPermission(provider);
    return { started: false };
  }
  const tab = await findMatchingTab(provider);
  const existingIsUsageEntry = tab?.id != null && isUsageViewOpen(provider, tab.url);
  // A popup-triggered refresh is automatic.  It must not repurpose a user's ordinary chat
  // tab simply because its broad urlMatch happens to include the provider's host.
  if (tab?.id != null && (existingIsUsageEntry || !background)) {
    const pending = beginRefresh(providerId, tab.id, background, false);
    if (!existingIsUsageEntry) {
      // Refresh is an explicit action, so it may move a matching chat tab to its usage entry.
      await injectCapture(tab.id, provider, true, background, true, pending.requestId);
    } else {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_NOW', providerId: provider.id, requestId: pending.requestId });
      } catch {
        await injectCapture(tab.id, provider, true, background, false, pending.requestId);
      }
    }
    return { started: true, tabId: tab.id, requestId: pending.requestId, completion: pending.completion };
  }
  // Popup-open refreshes must not steal focus (which would close the popup).  The tab is closed
  // after CAPTURE_RESULT / CAPTURE_FAILURE, so no background tabs accumulate.
  const created = await chrome.tabs.create(tabCreateProperties(provider.url, !background, provider.cookieStoreId));
  if (created.id == null) return { started: false };
  const pending = beginRefresh(providerId, created.id, background, background);
  if (created.status === 'complete') void injectCapture(created.id, provider, true, background, false, pending.requestId);
  return { started: true, tabId: created.id, requestId: pending.requestId, completion: pending.completion };
}

async function refreshDashboard(): Promise<{ refreshed: number; skipped: number; timedOut: number }> {
  const providers = (await getDashboard()).providers;
  const permitted = await Promise.all(providers.map(async (provider) => ({ provider, allowed: await hasPermission(provider) })));
  const eligible = permitted.filter((item) => item.allowed).map((item) => item.provider);
  const attempts = await Promise.all(eligible.map(async (provider) => {
    const started = await refreshProvider(provider.id, true);
    if (!started.started || !started.completion) return 'skipped' as const;
    const completed = await Promise.race([
      started.completion.then(() => true),
      delay(15_000).then(() => false),
    ]);
    if (!completed) {
      const landed = started.tabId == null ? null : await chrome.tabs.get(started.tabId).catch(() => null);
      const reason = landed?.url && !isOnProviderUsageEntry(provider, landed.url)
        ? 'The usage page did not open. Sign in to the service in this browser, then refresh.'
        : 'Timed out while refreshing usage data.';
      await updateFailure(provider.id, reason, started.requestId);
      finishRefresh(provider.id, started.requestId, started.tabId);
      return 'timed_out' as const;
    }
    return 'refreshed' as const;
  }));
  return {
    refreshed: attempts.filter((result) => result === 'refreshed').length,
    skipped: providers.length - eligible.length + attempts.filter((result) => result === 'skipped').length,
    timedOut: attempts.filter((result) => result === 'timed_out').length,
  };
}

/** True when the open tab is already on the registered usage entry (incl. query like ?_s=usage). */
function isOnProviderUsageEntry(provider: ProviderConfig, currentUrl: string | undefined): boolean {
  if (!currentUrl) return false;
  try {
    const want = new URL(provider.url);
    const have = new URL(currentUrl);
    if (want.origin !== have.origin) return false;
    const wantPath = want.pathname.replace(/\/$/, '') || '/';
    const havePath = have.pathname.replace(/\/$/, '') || '/';
    if (wantPath !== havePath) return false;
    // Registered search (e.g. Grok ?_s=usage) must be present so the usage sheet is open.
    if (want.search && want.search !== have.search) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the usage view itself is showing. Some services open it from the URL hash
 * (`/new#settings/usage`), where the same path without the hash is an ordinary new chat.
 */
function isUsageViewOpen(provider: ProviderConfig, currentUrl: string | undefined): boolean {
  if (!currentUrl || !isOnProviderUsageEntry(provider, currentUrl)) return false;
  const wantHash = new URL(provider.url).hash;
  return !wantHash || wantHash === new URL(currentUrl).hash;
}

export async function startPicker(
  providerId: string,
  metricId?: string,
  sender?: chrome.runtime.MessageSender,
  pickerMode: PickerMode = 'metrics',
): Promise<{ started: boolean; tabId?: number; reason?: string }> {
  const provider = await getProvider(providerId);
  if (!provider) return { started: false, reason: 'provider_missing' };
  if (!(await hasPermission(provider))) {
    obsLog('bg.teach.no-permission', { providerId });
    return { started: false, reason: 'permission_denied' };
  }
  const active = sender?.tab?.id != null ? sender.tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

  const arm = (tabId: number, closeTabOnExit: boolean) => {
    pendingPickers.set(tabId, {
      providerId,
      metricId,
      returnTabId: active?.id !== tabId ? active?.id : undefined,
      pickerMode,
      closeTabOnExit,
    });
  };

  /** Immediate start + delayed retries (Grok usage sheet / SPA hydration). */
  const kickUntilStarted = async (tabId: number): Promise<boolean> => {
    const pending = pendingPickers.get(tabId);
    if (!pending) return teachSessions.get(tabId)?.providerId === providerId;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete' && tab.url && matchesProviderUrl(provider, tab.url)) {
        if (await activatePickerOnTab(tabId, provider, pending)) return true;
      }
    } catch {
      /* tab may be mid-navigation */
    }
    for (const waitMs of [400, 1000, 2200]) {
      await delay(waitMs);
      if (teachSessions.get(tabId)?.providerId === providerId && !pendingPickers.has(tabId)) return true;
      const still = pendingPickers.get(tabId) ?? pending;
      pendingPickers.set(tabId, still);
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url && matchesProviderUrl(provider, tab.url)) {
          if (await activatePickerOnTab(tabId, provider, still)) return true;
        }
      } catch {
        /* ignore */
      }
    }
    return teachSessions.get(tabId)?.providerId === providerId && !pendingPickers.has(tabId);
  };

  // Prefer an already-open matching tab (user often has Grok usage open already).
  const existing = await findMatchingTab(provider);
  if (existing?.id != null) {
    const tabId = existing.id;
    arm(tabId, false);
    const onUsageEntry = isUsageViewOpen(provider, existing.url);
    try {
      if (!onUsageEntry) {
        // Navigate to the registered usage URL so the sheet/modal is visible for teaching.
        await chrome.tabs.update(tabId, { url: provider.url, active: true, autoDiscardable: false });
      } else {
        await chrome.tabs.update(tabId, { active: true, autoDiscardable: false });
      }
      if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true });
    } catch {
      /* onUpdated will retry */
    }
    obsLog('bg.teach.reuse-tab', { tabId, providerId, navigated: !onUsageEntry });
    const ok = await kickUntilStarted(tabId);
    if (ok) return { started: true, tabId };
    // Fall through: open a fresh tab if the existing one never accepted START_PICKER.
    obsLog('bg.teach.reuse-failed-create-new', { tabId, providerId });
    pendingPickers.delete(tabId);
  }

  const created = await chrome.tabs.create(tabCreateProperties(provider.url, true, provider.cookieStoreId));
  if (created.id == null) return { started: false, reason: 'tab_create_failed' };
  arm(created.id, true);
  obsLog('bg.teach.new-tab', { tabId: created.id, providerId });
  const ok = await kickUntilStarted(created.id);
  return ok
    ? { started: true, tabId: created.id }
    : { started: false, tabId: created.id, reason: 'content_script_unreachable' };
}

/**
 * What identifies the taught element: its first selector, or — when no selector fit within the
 * stored bounds — the rest of its fingerprint, so two selectorless elements do not look the same.
 * The nearby label holds the live value, so its numbers are folded the same way the picker folds
 * them for textFingerprint; otherwise the same element would look new after its value changed.
 */
function elementKey(metric: TaughtMetric): string {
  const anchor = metric.valueAnchor;
  if (!anchor) return '';
  if (anchor.selectors[0]) return anchor.selectors[0];
  const nearbyLabel = anchor.nearbyLabel == null
    ? null
    : anchor.nearbyLabel.replace(/-?\d+(?:[,.]\d+)?\s*%?/g, '#').replace(/\s+/g, ' ').trim();
  return `\u0000${JSON.stringify([anchor.tagName ?? null, anchor.role ?? null, anchor.textFingerprint ?? null, nearbyLabel])}`;
}

/** FNV-1a over the exact text (no digit folding), so nth-of-type(1) and nth-of-type(3) differ. */
function exactFingerprint(value: string): string {
  let hash = 2166136261;
  for (const character of value.slice(0, 2_048)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * The picker's generated metricId folds digits before hashing, so sibling rows that differ only by
 * a number get the same id and the later one silently replaced the earlier one. When the id is
 * already used for a different element, give this one a distinct id derived from the exact
 * selector. An explicit re-teach (the session was started for this metric id) keeps the id.
 * Once an element has its distinct id, it keeps it even after the base id becomes free again.
 */
async function distinctMetricId(metric: TaughtMetric, session: TeachSession, providerId: string): Promise<TaughtMetric> {
  if (session.metricId === metric.metricId) return metric;
  const provider = await getProvider(providerId);
  const known = [...session.metrics, ...(provider?.metrics ?? [])];
  const key = elementKey(metric);
  const suffix = `-${exactFingerprint(`${metric.label}:${key}`)}`;
  const distinct = { ...metric, metricId: `${metric.metricId.slice(0, PROVIDER_ID_MAX_LENGTH - suffix.length)}${suffix}` };
  if (known.some((item) => item.metricId === distinct.metricId)) return distinct;
  const usedElsewhere = known.some((item) => item.metricId === metric.metricId && elementKey(item) !== key);
  return usedElsewhere ? distinct : metric;
}

async function stagedSession(message: { providerId: string }, sender?: chrome.runtime.MessageSender) {
  const tabId = sender?.tab?.id;
  if (tabId == null) return null;
  const session = await loadTeachSession(tabId);
  return session?.providerId === message.providerId ? { tabId, session } : null;
}

function optionsPageUrl(providerId?: string): string {
  const base = chrome.runtime.getURL('options.html');
  if (!providerId) return base;
  return `${base}?provider=${encodeURIComponent(providerId)}`;
}

function isOptionsTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  const base = optionsPageUrl();
  // Match options.html with or without query (trySamples=1) / hash.
  return url === base || url.startsWith(`${base}?`) || url.startsWith(`${base}#`);
}

async function findOptionsTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => {
      // Discarded / mid-load tabs often expose pendingUrl instead of url.
      const candidate = tab.url ?? (tab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
      return isOptionsTabUrl(candidate);
    })
    .sort((a, b) => (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER));
}

async function closeDuplicateOptionsTabs(keeper: chrome.tabs.Tab, allOptions: chrome.tabs.Tab[], url: string): Promise<void> {
  if (keeper.id == null || allOptions.length <= 1) return;
  try {
    await chrome.tabs.update(keeper.id, { url, active: true, autoDiscardable: false });
    if (keeper.windowId != null) await chrome.windows.update(keeper.windowId, { focused: true });
  } catch { /* best-effort focus on keeper */ }
  for (const dup of allOptions) {
    if (dup.id == null || dup.id === keeper.id) continue;
    try {
      await chrome.tabs.remove(dup.id);
    } catch { /* already closed */ }
  }
}

/**
 * Focus an existing options tab, or open a fresh one.
 * Always re-navigates to the current extension URL: after chrome://extensions reload,
 * old options tabs still match the URL but show a dead "Extension page" error until refreshed.
 * chrome.runtime.openOptionsPage() can "succeed" while only focusing that zombie tab.
 */
export async function openOptionsPageReliable(providerId?: string): Promise<{ opened: boolean; tabId?: number }> {
  const startedAt = perfNow();
  const url = optionsPageUrl(providerId);
  const findStartedAt = perfNow();
  const allOptions = await findOptionsTabs();
  const existing = allOptions[0];
  const findMs = perfNow() - findStartedAt;
  obsLog('bg.openOptions.start', {
    optionsTabCount: allOptions.length,
    existingId: existing?.id ?? null,
    discarded: existing?.discarded ?? null,
    status: existing?.status ?? null,
    // Structural only — extension URL shape, not page content.
    hadUrl: Boolean(existing?.url),
    hadPendingUrl: Boolean((existing as chrome.tabs.Tab & { pendingUrl?: string } | undefined)?.pendingUrl),
    hasProvider: Boolean(providerId),
  });
  if (existing?.id != null) {
    try {
      // Force a live navigation every time (not only when discarded).
      await chrome.tabs.update(existing.id, { url, active: true, autoDiscardable: false });
      if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true });
      if (allOptions.length > 1) await closeDuplicateOptionsTabs(existing, allOptions, url);
      const payload = { path: 'update-existing', findMs: Math.round(findMs), tabId: existing.id, optionsTabCount: allOptions.length };
      obsLog('bg.openOptions.done', { ...payload, ms: Math.round(perfNow() - startedAt) });
      perfLog('bg.openOptions', startedAt, payload, 20);
      return { opened: true, tabId: existing.id };
    } catch (error) {
      obsLog('bg.openOptions.update-existing-failed', {
        tabId: existing.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      /* fall through and create */
    }
  }
  try {
    const created = await chrome.tabs.create({ url, active: true });
    const afterCreate = await findOptionsTabs();
    let finalTabId = created.id;
    if (afterCreate.length > 1 && afterCreate[0]?.id != null) {
      await closeDuplicateOptionsTabs(afterCreate[0], afterCreate, url);
      finalTabId = afterCreate[0].id;
    }
    const payload = { path: 'create', findMs: Math.round(findMs), tabId: finalTabId, optionsTabCount: allOptions.length };
    obsLog('bg.openOptions.done', { ...payload, ms: Math.round(perfNow() - startedAt) });
    perfLog('bg.openOptions', startedAt, payload, 20);
    return { opened: finalTabId != null, tabId: finalTabId };
  } catch {
    // Last resort for hosts that only allow the options API.
    try {
      await chrome.runtime.openOptionsPage();
      const payload = { path: 'openOptionsPage-api', findMs: Math.round(findMs) };
      obsLog('bg.openOptions.done', { ...payload, ms: Math.round(perfNow() - startedAt) });
      perfLog('bg.openOptions', startedAt, payload, 20);
      return { opened: true };
    } catch {
      obsLog('bg.openOptions.done', { path: 'failed', findMs: Math.round(findMs), ms: Math.round(perfNow() - startedAt) });
      perfLog('bg.openOptions', startedAt, { path: 'failed', findMs: Math.round(findMs) }, 0);
      return { opened: false };
    }
  }
}

async function restoreTeachOrigin(tabId: number, returnTabId: number | undefined, closeTabOnExit: boolean): Promise<void> {
  // Only close tabs we opened for teach — never kill the user's already-open Grok/Codex tab.
  if (closeTabOnExit) {
    try { await chrome.tabs.remove(tabId); } catch { /* The user may already have closed the picker tab. */ }
  }
  if (returnTabId != null && returnTabId !== tabId) {
    try {
      await chrome.tabs.update(returnTabId, { active: true });
      const tab = await chrome.tabs.get(returnTabId);
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
      return;
    } catch {
      /* Origin tab may be gone — fall back to options. */
    }
  }
  if (closeTabOnExit) await openOptionsPageReliable();
}

function snapshotFromLiveReads(provider: ProviderConfig, session: TeachSession, now = new Date().toISOString()): NormalizedSnapshot | null {
  const metrics: NormalizedMetric[] = [];
  for (const taught of session.metrics) {
    const live = session.liveReads[taught.metricId];
    if (!live) continue;
    const interpretation = taught.interpretation ?? 'unknown';
    const isUsedInterpretation = interpretation === 'used_percent' || interpretation === 'used_total';
    const used = isUsedInterpretation ? live.used ?? live.value : live.used;
    // Do not also fold live.value into remaining for a used_* interpretation: that duplicated
    // "42% used" into "42% remaining" instead of leaving remaining unset.
    const remaining = !isUsedInterpretation
      && (interpretation === 'remaining_percent' || interpretation === 'remaining_total' || interpretation === 'absolute_value' || taught.unit === 'percent')
      ? live.remaining ?? live.value
      : live.remaining;
    metrics.push({
      id: taught.metricId,
      label: taught.label,
      kind: taught.kind,
      unit: taught.unit === 'custom' ? live.unit : taught.unit,
      window: { id: taught.metricId, label: taught.windowLabel ?? taught.label },
      used,
      remaining,
      total: live.total ?? (taught.unit === 'percent' || live.unit === 'percent' ? 100 : null),
      resetAt: live.resetAt ?? null,
      resetLabel: live.resetLabel ?? null,
      confidence: 'taught',
      evidence: {
        value: live.evidence,
        label: taught.label,
        reset: live.resetLabel ?? null,
        semanticSignals: live.semanticSignals,
      },
    });
  }
  if (metrics.length === 0) return null;
  return {
    providerId: provider.id,
    displayName: provider.displayName,
    capturedAt: now,
    source: 'user_taught',
    status: 'ok',
    metrics,
    warningReason: null,
    lastFailureReason: null,
  };
}

/** Merge a Done snapshot with the stored one by metric id, keeping only metrics the provider still has. */
async function withEarlierTeachValues(provider: ProviderConfig, fresh: NormalizedSnapshot): Promise<NormalizedSnapshot> {
  const previous = await getSnapshot(provider.id);
  if (!previous || previous.metrics.length === 0) return fresh;
  const freshById = new Map(fresh.metrics.map((metric) => [metric.id, metric]));
  const earlierById = new Map(previous.metrics.map((metric) => [metric.id, metric]));
  const metrics: NormalizedMetric[] = [];
  for (const taught of provider.metrics) {
    const value = freshById.get(taught.metricId) ?? earlierById.get(taught.metricId);
    if (value) metrics.push(value);
  }
  const known = new Set(provider.metrics.map((metric) => metric.metricId));
  for (const metric of fresh.metrics) if (!known.has(metric.id)) metrics.push(metric);
  return { ...fresh, metrics };
}

async function saveCompletedTeach(tabId: number, session: TeachSession): Promise<boolean> {
  const provider = await getProvider(session.providerId);
  if (!provider) return false;
  // Account-only teach is already persisted by SAVE_ACCOUNT_ANCHOR — let Done return.
  if (session.metrics.length === 0) return session.accountSaved;
  const metrics = [...provider.metrics];
  for (const staged of session.metrics) {
    // Merge by metricId only. Matching on label silently overwrote an older metric
    // when two taught values happened to share a display name (e.g. multi-column
    // pages where refine mis-labeled a second column). Re-teach keeps the same
    // metricId, so intentional updates still replace in place.
    const index = metrics.findIndex((metric) => metric.metricId === staged.metricId);
    if (index >= 0) metrics[index] = { ...staged, metricId: metrics[index].metricId };
    else metrics.push(staged);
  }
  const now = new Date().toISOString();
  const nextProvider = { ...provider, mode: 'taught' as const, metrics, updatedAt: now };
  // A provider that would fail the schema is not written; report the failure instead of saved:true.
  if (!(await upsertProvider(nextProvider))) return false;
  // Persist values observed at click time so the dashboard is not empty when re-query fails on SPA pages.
  const sessionSnapshot = snapshotFromLiveReads(nextProvider, session, now);
  if (sessionSnapshot) {
    // The session only holds the metrics clicked this time; keep the stored values of the others.
    const liveSnapshot = await withEarlierTeachValues(nextProvider, sessionSnapshot);
    await updateFromSnapshot(nextProvider.id, liveSnapshot);
    diagLog('bg.teach.live-snapshot', {
      providerId: nextProvider.id,
      metrics: liveSnapshot.metrics.length,
    });
    // Optional background re-read. Do not await: Done must return to Settings quickly, and
    // updateFromSnapshot already refuses to wipe these live values with an empty capture.
    void chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_NOW', providerId: nextProvider.id }).catch(() => {
      /* live snapshot already stored */
    });
  } else {
    // e.g. only a reset anchor was re-taught: values already on the dashboard stay visible.
    const previous = await getSnapshot(provider.id);
    if (!previous || previous.metrics.length === 0) {
      const state = await getRuntimeState(provider.id);
      await setRuntimeState({ ...state, status: 'never_seen', confidence: 'taught', errorLabel: null, consecutiveFailures: 0 });
    }
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_NOW', providerId: nextProvider.id });
    } catch {
      /* no live values and capture unavailable */
    }
  }
  return true;
}

async function requestPermission(providerId: string): Promise<{ granted: boolean }> {
  const provider = await getProvider(providerId);
  if (!provider) return { granted: false };
  try {
    const granted = await chrome.permissions.request({ origins: [originPattern(provider.url)] });
    await syncPermission(providerId, granted);
    return { granted };
  } catch (error) {
    await updateFailure(providerId, error instanceof Error ? error.message : 'Permission request failed');
    return { granted: false };
  }
}

async function syncPermission(providerId: string, granted: boolean): Promise<void> {
  const snapshot = await getSnapshot(providerId);
  const state = await getRuntimeState(providerId);
  // Having access resolves only a missing-access state. A reported read problem must survive an
  // ordinary Save, or old values would be shown as "ok".
  if (granted && state.status !== 'needs_permission') return;
  await setRuntimeState({
    ...state,
    status: granted ? (snapshot ? 'ok' : 'never_seen') : 'needs_permission',
    errorLabel: granted ? null : 'Host permission was denied.',
  });
}

function validBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= PROVIDER_ID_MAX_LENGTH;
}

function currentRefreshAccepts(providerId: string, requestId: string | undefined, senderTabId: number | undefined): boolean {
  const pending = pendingRefreshes.get(providerId);
  if (requestId) {
    return Boolean(pending && pending.requestId === requestId && senderTabId === pending.tabId);
  }
  // Automatic captures have no request ID. They remain valid unless a forced refresh is
  // currently owned by another tab, in which case accepting them would complete that request.
  return !pending || senderTabId === pending.tabId;
}

export async function handleMessage(rawMessage: RuntimeMessage | unknown, sender?: chrome.runtime.MessageSender): Promise<unknown> {
  if (!rawMessage || typeof rawMessage !== 'object' || typeof (rawMessage as { type?: unknown }).type !== 'string') {
    return { error: 'invalid_message' };
  }
  const message = rawMessage as RuntimeMessage;
  switch (message.type) {
    case 'GET_DASHBOARD': {
      const startedAt = perfNow();
      const dashboard = await getDashboard();
      // Pure read: mark stale in the response only.
      // Never write storage here — options/popup listen to chrome.storage.onChanged and call
      // GET_DASHBOARD again, so setRuntimeState on every stale provider was an infinite loop
      // that freezes the whole browser when Settings opens with any aged snapshot.
      const providers = dashboard.providers.map((provider) => {
        const snapshot = dashboard.snapshots[provider.id];
        const state = dashboard.runtimeStates[provider.id];
        // These need the user's action; "stale" would hide the button or the reason for it.
        const failedSinceCapture = state.status === 'error' && state.lastFailureAt != null && snapshot != null
          && Date.parse(state.lastFailureAt) > Date.parse(snapshot.capturedAt);
        const needsAction = state.status === 'needs_teaching' || state.status === 'needs_permission' || failedSinceCapture;
        if (snapshot && !needsAction && isStale(snapshot, provider)) {
          return [provider.id, { ...state, stale: true, status: 'stale' as const }] as const;
        }
        return [provider.id, state] as const;
      });
      perfLog('bg.GET_DASHBOARD', startedAt, { providerCount: dashboard.providers.length }, 30);
      return { ...dashboard, runtimeStates: Object.fromEntries(providers) };
    }
    case 'GET_PROVIDER_CONTEXT': {
      const candidates = await providersForUrl(message.url, tabCookieStoreId(sender?.tab));
      const provider = candidates[0];
      if (!provider) return null;
      return { provider, permissionGranted: await hasPermission(provider), candidates } satisfies ProviderContext;
    }
    case 'RESOLVE_ACCOUNT': {
      // Hashing stays in the worker so the per-install salt never reaches a content script.
      const salt = await getAccountSalt();
      for (const reading of message.readings) {
        const provider = await getProvider(reading.providerId);
        if (!provider?.accountKeyHash) continue;
        const hash = await hashAccountKey(reading.text, salt);
        if (hash && hash === provider.accountKeyHash) {
          diagLog('bg.account.resolved', { providerId: provider.id, readings: message.readings.length });
          return { providerId: provider.id };
        }
      }
      diagLog('bg.account.unresolved', { readings: message.readings.length });
      return { providerId: null };
    }
    case 'SAVE_ACCOUNT_ANCHOR': {
      const provider = await getProvider(message.providerId);
      if (!provider) return { saved: false };
      const accountAnchor = safeParseAccountAnchor(message.accountAnchor);
      if (!accountAnchor) return { saved: false };
      const accountKeyHash = await hashAccountKey(message.text, await getAccountSalt());
      if (!accountKeyHash) return { saved: false };
      const accountWritten = await upsertProvider({
        ...provider,
        accountAnchor,
        accountKeyHash,
        updatedAt: new Date().toISOString(),
      });
      if (!accountWritten) return { saved: false };
      const teachTabId = sender?.tab?.id;
      if (teachTabId != null) {
        const session = await loadTeachSession(teachTabId);
        // Done must be reachable when the user taught only the account.
        if (session?.providerId === message.providerId) {
          session.accountSaved = true;
          await setTeachSession(teachTabId, session);
        }
      }
      // Structural only — never log the identity text itself.
      obsLog('bg.teach.account-saved', { providerId: provider.id });
      return { saved: true };
    }
    case 'CAPTURE_RESULT': {
      const snapshot = safeParseSnapshot(message.snapshot);
      const requestId = typeof message.requestId === 'string' && message.requestId.length <= 160
        ? message.requestId
        : undefined;
      if (!validBoundedId(message.providerId)
        || !snapshot
        || snapshot.providerId !== message.providerId
        || (message.requestId != null && !requestId)) {
        return { ok: false, error: 'invalid_capture_result' };
      }
      if (!currentRefreshAccepts(message.providerId, requestId, sender?.tab?.id)) {
        return { ok: false, error: 'stale_capture_result' };
      }
      if (!requestId && snapshot.source === 'user_taught' && snapshot.metrics.length === 0) {
        // An automatic read on the same path without the usage view (e.g. a new chat) finds
        // nothing by design; it is not a failed read of the taught values.
        const provider = await getProvider(message.providerId);
        const tabUrl = sender?.tab?.url;
        if (provider && isOnProviderUsageEntry(provider, tabUrl) && !isUsageViewOpen(provider, tabUrl)) return { ok: true };
      }
      await updateFromSnapshot(message.providerId, snapshot);
      finishRefresh(message.providerId, requestId, sender?.tab?.id);
      return { ok: true };
    }
    case 'CAPTURE_FAILURE': {
      const requestId = typeof message.requestId === 'string' && message.requestId.length <= 160
        ? message.requestId
        : undefined;
      if (!validBoundedId(message.providerId)
        || typeof message.reason !== 'string'
        || message.reason.length === 0
        || message.reason.length > 2_048
        || (message.requestId != null && !requestId)) {
        return { ok: false, error: 'invalid_capture_failure' };
      }
      if (!currentRefreshAccepts(message.providerId, requestId, sender?.tab?.id)) {
        return { ok: false, error: 'stale_capture_failure' };
      }
      await updateFailure(message.providerId, message.reason, requestId);
      finishRefresh(message.providerId, requestId, sender?.tab?.id);
      return { ok: false };
    }
    case 'REFRESH_PROVIDER':
      return refreshProvider(message.providerId);
    case 'REFRESH_DASHBOARD':
      return refreshDashboard();
    case 'OPEN_PROVIDER': {
      const provider = await getProvider(message.providerId);
      if (!provider) return { opened: false };
      const tab = await chrome.tabs.create(tabCreateProperties(provider.url, true, provider.cookieStoreId));
      return { opened: tab.id != null, tabId: tab.id };
    }
    case 'OPEN_OPTIONS':
      return openOptionsPageReliable(message.providerId);
    case 'REQUEST_PERMISSION':
      return requestPermission(message.providerId);
    case 'SYNC_PERMISSION':
      await syncPermission(message.providerId, message.granted);
      return { synced: true };
    case 'UPSERT_PROVIDER': {
      const provider = safeParseProvider(message.provider);
      if (!provider || typeof message.permissionGranted !== 'boolean') {
        return { saved: false, error: 'invalid_provider' };
      }
      const previous = await getProvider(provider.id);
      if (!(await upsertProvider(provider))) return { saved: false, error: 'invalid_provider' };
      // Values and problems of another page, or of taught values that are no longer read, do not apply.
      if (previous && (previous.url !== provider.url || (previous.mode === 'taught' && provider.mode !== 'taught'))) {
        await clearSnapshot(provider.id);
        await setRuntimeState(makeRuntimeState(provider.id));
      }
      if (message.permissionGranted) await syncPermission(provider.id, true);
      else await setRuntimeState({ ...makeRuntimeState(provider.id, 'needs_permission'), errorLabel: 'Host permission is required to read this page.' });
      return { saved: true };
    }
    case 'APPLY_STARTER_PROVIDERS': {
      if (!Array.isArray(message.providers)
        || message.providers.length === 0
        || message.providers.length > PROVIDER_COLLECTION_MAX_LENGTH
        || (message.replaceExisting != null && typeof message.replaceExisting !== 'boolean')) {
        return { added: [], skipped: [], replaced: [], error: 'invalid_starter_providers' };
      }
      const providers = message.providers.map(safeParseRemoteProvider);
      if (providers.some((provider) => provider == null)) {
        return { added: [], skipped: [], replaced: [], error: 'invalid_starter_providers' };
      }
      return applyStarterProviders(providers as ProviderConfig[], { replaceExisting: message.replaceExisting === true });
    }
    case 'DELETE_PROVIDER':
      if (!validBoundedId(message.providerId)) return { deleted: false, error: 'invalid_provider_id' };
      await deleteProvider(message.providerId);
      return { deleted: true };
    case 'REORDER_PROVIDERS': {
      if (!Array.isArray(message.ids)
        || message.ids.length > PROVIDER_COLLECTION_MAX_LENGTH
        || message.ids.some((id) => !validBoundedId(id))
        || new Set(message.ids).size !== message.ids.length) {
        return { reordered: false, error: 'invalid_provider_order' };
      }
      await reorderProviders(message.ids);
      return { reordered: true };
    }
    case 'START_PICKER':
      return startPicker(message.providerId, message.metricId, sender, message.pickerMode);
    case 'SAVE_METRIC': {
      // Page-derived anchors must fit the stored schema, or Done would write a provider that the
      // next read drops (and the next write then erases).
      const stagedMetric = safeParseTaughtMetric(message.metric);
      if (!stagedMetric) {
        const current = await stagedSession(message, sender);
        return { saved: false, error: 'invalid_metric', metrics: current?.session.metrics ?? [] };
      }
      let staged = await stagedSession(message, sender);
      // Recover a teach session if the tab still has the picker but pendingPicker was lost (SPA reloads, race on tabs.create).
      if (!staged && sender?.tab?.id != null) {
        const recovered: TeachSession = {
          providerId: message.providerId,
          returnTabId: undefined,
          pickerMode: 'metrics',
          closeTabOnExit: false,
          metrics: [],
          liveReads: {},
          accountSaved: false,
        };
        staged = { tabId: sender.tab.id, session: recovered };
      }
      if (!staged) return { saved: false, metrics: [] };
      const resolved = await distinctMetricId(stagedMetric, staged.session, message.providerId);
      const index = staged.session.metrics.findIndex((metric) => metric.metricId === resolved.metricId);
      if (index >= 0) staged.session.metrics[index] = resolved;
      else staged.session.metrics.push(resolved);
      if (message.liveRead && message.liveRead.value != null) {
        staged.session.liveReads[resolved.metricId] = {
          value: message.liveRead.value,
          used: message.liveRead.used,
          remaining: message.liveRead.remaining,
          total: message.liveRead.total,
          unit: message.liveRead.unit,
          evidence: message.liveRead.evidence,
          semanticSignals: message.liveRead.semanticSignals,
          resetLabel: message.liveRead.resetLabel ?? null,
          resetAt: message.liveRead.resetAt ?? null,
        };
      }
      await setTeachSession(staged.tabId, staged.session);
      return { saved: true, metrics: staged.session.metrics };
    }
    case 'SAVE_RESET_ANCHOR': {
      const staged = await stagedSession(message, sender);
      if (!staged || staged.session.pickerMode !== 'reset' || staged.session.metricId !== message.metricId) return { saved: false, metrics: [] };
      const provider = await getProvider(message.providerId);
      const existing = provider?.metrics.find((metric) => metric.metricId === message.metricId);
      if (!existing) return { saved: false, metrics: [] };
      const resetAnchor = safeParseAnchor(message.resetAnchor);
      if (!resetAnchor) return { saved: false, error: 'invalid_metric', metrics: staged.session.metrics };
      staged.session.metrics = [{ ...existing, resetAnchor }];
      await setTeachSession(staged.tabId, staged.session);
      return { saved: true, metrics: staged.session.metrics };
    }
    case 'RENAME_METRIC': {
      const staged = await stagedSession(message, sender);
      const label = message.label.trim().slice(0, 80);
      if (!label) return { renamed: false, metrics: staged?.session.metrics ?? [] };
      if (staged) {
        staged.session.metrics = staged.session.metrics.map((metric) => metric.metricId === message.metricId ? { ...metric, label, windowLabel: label } : metric);
        await setTeachSession(staged.tabId, staged.session);
        return { renamed: true, metrics: staged.session.metrics };
      }
      const provider = await getProvider(message.providerId);
      if (!provider || !provider.metrics.some((metric) => metric.metricId === message.metricId)) return { renamed: false, metrics: [] };
      const metrics = provider.metrics.map((metric) => metric.metricId === message.metricId ? { ...metric, label, windowLabel: label } : metric);
      if (!(await upsertProvider({ ...provider, metrics, updatedAt: new Date().toISOString() }))) {
        return { renamed: false, metrics: provider.metrics };
      }
      const snapshot = await getSnapshot(provider.id);
      if (snapshot) {
        await setSnapshot({
          ...snapshot,
          metrics: snapshot.metrics.map((metric) => metric.id === message.metricId ? { ...metric, label, window: { ...metric.window, label } } : metric),
        });
      }
      return { renamed: true, metrics };
    }
    case 'REMOVE_METRIC': {
      const staged = await stagedSession(message, sender);
      if (staged) {
        staged.session.metrics = staged.session.metrics.filter((metric) => metric.metricId !== message.metricId);
        delete staged.session.liveReads[message.metricId];
        await setTeachSession(staged.tabId, staged.session);
        return { removed: true, metrics: staged.session.metrics };
      }
      const provider = await getProvider(message.providerId);
      if (!provider) return { removed: false };
      const metrics = provider.metrics.filter((metric) => metric.metricId !== message.metricId);
      if (metrics.length === provider.metrics.length) return { removed: false };
      // Without a taught value left there is nothing to read, so the provider is a page tile again.
      const mode = metrics.length === 0 && provider.mode === 'taught' ? 'auto' as const : provider.mode;
      if (!(await upsertProvider({ ...provider, mode, metrics, updatedAt: new Date().toISOString() }))) return { removed: false };
      const snapshot = await getSnapshot(provider.id);
      const state = await getRuntimeState(provider.id);
      const values = snapshot?.metrics.filter((metric) => metric.id !== message.metricId) ?? [];
      if (!snapshot || values.length === 0) {
        await clearSnapshot(provider.id);
        await setRuntimeState({ ...state, status: 'never_seen', errorLabel: null, consecutiveFailures: 0 });
        return { removed: true };
      }
      // Keep the other values. When the deleted metric was the only unread one, its warning goes too.
      const allRead = metrics.every((metric) => !metric.enabled || !metric.valueAnchor || values.some((value) => value.id === metric.metricId));
      // A page total standing in for a taught value still has to say so.
      const usesFallback = values.some((value) => value.evidence.semanticSignals.includes(HEADLINE_FALLBACK_SIGNAL));
      const status = usesFallback ? 'warning' as const : 'ok' as const;
      const warningReason = usesFallback ? HEADLINE_FALLBACK_WARNING : null;
      await setSnapshot({
        ...snapshot,
        metrics: values,
        ...(allRead ? { status, warningReason, lastFailureReason: null } : {}),
      });
      if (allRead && (state.status === 'warning' || state.status === 'needs_teaching')) {
        await setRuntimeState({ ...state, status, errorLabel: warningReason, consecutiveFailures: 0 });
      }
      return { removed: true };
    }
    case 'RESET_TEACH': {
      const provider = await getProvider(message.providerId);
      if (!provider) return { reset: false };
      // Drop broken taught anchors so the next Track starts clean (user is stuck on "Grok Build not read").
      const resetWritten = await upsertProvider({
        ...provider,
        metrics: [],
        mode: 'auto',
        updatedAt: new Date().toISOString(),
      });
      if (!resetWritten) return { reset: false };
      await clearSnapshot(provider.id);
      const state = await getRuntimeState(provider.id);
      await setRuntimeState({
        ...state,
        status: 'never_seen',
        errorLabel: null,
        consecutiveFailures: 0,
        stale: false,
        confidence: 'none',
      });
      obsLog('bg.teach.reset', { providerId: provider.id });
      return { reset: true };
    }
    case 'DONE_TEACH': {
      const staged = await stagedSession(message, sender);
      if (!staged) return { saved: false };
      const saved = await saveCompletedTeach(staged.tabId, staged.session);
      if (!saved) return { saved: false };
      await deleteTeachSession(staged.tabId);
      await restoreTeachOrigin(staged.tabId, staged.session.returnTabId, staged.session.closeTabOnExit);
      return { saved: true };
    }
    case 'CANCEL_TEACH': {
      const staged = await stagedSession(message, sender);
      if (!staged) return { cancelled: false };
      await deleteTeachSession(staged.tabId);
      await restoreTeachOrigin(staged.tabId, staged.session.returnTabId, staged.session.closeTabOnExit);
      return { cancelled: true };
    }
    case 'CAPTURE_NOW':
      if (sender?.tab?.id == null) return { ok: false };
      return { ok: true };
  }
}

async function bootstrap(): Promise<void> {
  await initializeStorage();
  const providers = await (await getDashboard()).providers;
  await Promise.all(providers.map(refreshStateForPermission));
}

chrome.runtime.onInstalled.addListener(() => void bootstrap());
chrome.runtime.onStartup.addListener(() => void bootstrap());
chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  void handleMessage(message, sender).then(sendResponse).catch((error) => sendResponse({ error: String(error) }));
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.url) return;
  void handleProviderTabReady(tabId, tab.url, tabCookieStoreId(tab));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingPickers.delete(tabId);
  void deleteTeachSession(tabId);
  for (const [providerId, pending] of pendingRefreshes) {
    if (pending.tabId !== tabId) continue;
    const requestId = pending.requestId;
    void updateFailure(providerId, 'tab closed during refresh', requestId)
      .finally(() => finishRefresh(providerId, requestId, tabId));
  }
});

void bootstrap();
