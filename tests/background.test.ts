import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractValue } from '../src/content/teach/extract';
import { makeMetric } from '../src/content/teach/picker';
import { formatMetric } from '../src/shared/format';
import type { RuntimeMessage } from '../src/shared/messages';
import type { ProviderConfig, TaughtMetric } from '../src/shared/schema';

function provider(): ProviderConfig {
  return {
    schema: 'many-ai-usage.provider.v1',
    id: 'fixture:continuous',
    displayName: 'Synthetic AI',
    url: 'https://example.test/usage',
    urlMatch: ['https://example.test/usage*'],
    mode: 'auto',
    displayEnabled: true,
    refreshIntervalMinutes: 15,
    metrics: [],
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    order: 0,
  };
}

function metric(metricId: string, label: string): TaughtMetric {
  return { metricId, label, kind: 'percent', unit: 'percent', interpretation: 'remaining_percent', enabled: true, valueAnchor: { selectors: [`#${metricId}`] } };
}

describe('background continuous teach sessions', () => {
  let state: Record<string, any>;
  /** chrome.storage.session survives a service-worker restart; module globals do not. */
  let sessionState: Record<string, any>;
  let updated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] | undefined;
  let background: typeof import('../src/background/index');
  let sendTabMessage: ReturnType<typeof vi.fn>;
  let createTab: ReturnType<typeof vi.fn>;
  let getTab: ReturnType<typeof vi.fn>;
  let removeTab: ReturnType<typeof vi.fn>;
  let updateTab: ReturnType<typeof vi.fn>;

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    vi.resetModules();
    state = { providers: [provider()], schemaVersion: 2 };
    sessionState = {};
    sendTabMessage = vi.fn(async () => ({ ok: true }));
    createTab = vi.fn(async () => ({ id: 99, url: 'https://example.test/usage' }));
    getTab = vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.test/usage', status: 'loading' }));
    removeTab = vi.fn(async () => undefined);
    updateTab = vi.fn(async () => undefined);
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const names = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(names.map((key) => [key, state[key]]));
          },
          set: async (values: Record<string, unknown>) => Object.assign(state, values),
          remove: async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];
          },
        },
        session: {
          get: async (keys: string | string[]) => {
            const names = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(names.filter((key) => key in sessionState).map((key) => [key, structuredClone(sessionState[key])]));
          },
          set: async (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values)) sessionState[key] = structuredClone(value);
          },
          remove: async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete sessionState[key];
          },
        },
      },
      permissions: { contains: async () => true, request: async () => true },
      scripting: { executeScript: async () => [] },
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
        getURL: (path: string) => `chrome-extension://test/${path.replace(/^\//, '')}`,
      },
      windows: { update: vi.fn(async () => undefined) },
      tabs: {
        query: async () => [{ id: 5, active: true, url: 'https://example.test/usage' }, { id: 6, url: 'https://example.test/usage' }],
        create: createTab,
        get: getTab,
        sendMessage: sendTabMessage,
        remove: removeTab,
        update: updateTab,
        reload: vi.fn(async () => undefined),
        onUpdated: { addListener: (listener: typeof updated) => { updated = listener; } },
        onRemoved: { addListener: vi.fn() },
      },
    };
    background = await import('../src/background/index');
    await Promise.resolve();
  });

  async function openTeachSession(): Promise<void> {
    // No open matching tab → create a dedicated teach tab (closeTabOnExit=true).
    (chrome.tabs.query as any) = vi.fn(async () => []);
    const result = await background.startPicker('fixture:continuous');
    expect(result).toEqual({ started: true, tabId: 99 });
    expect(createTab).toHaveBeenCalledWith({ url: 'https://example.test/usage', active: true });
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendTabMessage).toHaveBeenCalledWith(99, expect.objectContaining({ type: 'START_PICKER' }));
  }

  it('opens a new teach tab when no matching tab exists', async () => {
    await openTeachSession();
  });

  it('reuses an open matching tab and does not close it on Done', async () => {
    (chrome.tabs.query as any) = vi.fn(async () => [
      { id: 5, active: true, url: 'https://example.test/usage', status: 'complete', windowId: 1 },
    ]);
    getTab.mockImplementation(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.test/usage',
      status: 'complete',
      windowId: 1,
    }));
    removeTab.mockClear();
    createTab.mockClear();
    sendTabMessage.mockClear();
    const result = await background.startPicker('fixture:continuous');
    expect(result).toEqual({ started: true, tabId: 5 });
    expect(createTab).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendTabMessage).toHaveBeenCalledWith(5, expect.objectContaining({ type: 'START_PICKER' }));
    const sender = { tab: { id: 5 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('weekly', 'Weekly quota'),
      liveRead: { value: 62, used: null, remaining: 62, total: 100, unit: 'percent', evidence: '62%', semanticSignals: ['remaining'] },
    }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(removeTab).not.toHaveBeenCalled();
  });

  it('stages multiple metrics, supports rename/remove, and commits only on Done', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('weekly', 'Weekly quota'),
      liveRead: { value: 62, used: null, remaining: 62, total: 100, unit: 'percent', evidence: '62%', semanticSignals: ['remaining'] },
    }, sender);
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('credits', 'Credits'),
      liveRead: { value: 18, used: null, remaining: 18, total: null, unit: 'credits', evidence: '18 credits', semanticSignals: ['remaining'] },
    }, sender);
    const renamed = await background.handleMessage({ type: 'RENAME_METRIC', providerId: 'fixture:continuous', metricId: 'credits', label: 'Remaining credits' }, sender) as { metrics: TaughtMetric[] };
    expect(renamed.metrics.map((item) => item.label)).toEqual(['Weekly quota', 'Remaining credits']);
    expect(state.providers[0].metrics).toHaveLength(0);
    await background.handleMessage({ type: 'REMOVE_METRIC', providerId: 'fixture:continuous', metricId: 'weekly' }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state.providers[0].mode).toBe('taught');
    expect(state.providers[0].metrics.map((item: TaughtMetric) => item.label)).toEqual(['Remaining credits']);
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.remaining).toBe(18);
    expect(removeTab).toHaveBeenCalledWith(99);
  });

  it('keeps the staged teach session across a service-worker restart', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('weekly', 'Weekly quota'),
      liveRead: { value: 62, used: null, remaining: 62, total: 100, unit: 'percent', evidence: '62%', semanticSignals: ['remaining'] },
    }, sender);
    // The worker is stopped while idle: module globals are gone, storage.session is not.
    vi.resetModules();
    background = await import('../src/background/index');
    removeTab.mockClear();
    expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender))
      .toEqual({ saved: true });
    expect(state.providers[0].metrics.map((item: TaughtMetric) => item.metricId)).toEqual(['weekly']);
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.remaining).toBe(62);
    // closeTabOnExit survives too, so the dedicated teach tab is still closed.
    expect(removeTab).toHaveBeenCalledWith(99);
    expect(Object.keys(sessionState)).toHaveLength(0);
  });

  it('discards every staged metric on Cancel', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: metric('weekly', 'Weekly quota') }, sender);
    await background.handleMessage({ type: 'CANCEL_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state.providers[0].metrics).toHaveLength(0);
    expect(removeTab).toHaveBeenCalledWith(99);
  });

  it('shows the remaining share immediately after teaching used percentages', async () => {
    document.body.innerHTML = '<p id="a">42% used</p><p id="b" aria-valuenow="3" aria-valuemax="5">使用済</p>';
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    for (const element of document.querySelectorAll('p')) {
      await background.handleMessage({
        type: 'SAVE_METRIC', providerId: 'fixture:continuous',
        metric: makeMetric(element, element.id), liveRead: extractValue(element),
      }, sender);
    }
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state[SNAPSHOT_KEY].metrics.map(formatMetric)).toEqual(['58%', '40%']);
  });

  it('keeps teach-time live values when a later empty CAPTURE_RESULT arrives', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('weekly', 'Weekly quota'),
      liveRead: {
        value: 66,
        used: 66,
        remaining: null,
        total: 100,
        unit: 'percent',
        evidence: '66% 使用済',
        semanticSignals: ['used'],
        resetLabel: '2026年7月24日 9:15 にリセット',
        resetAt: new Date(2026, 6, 24, 9, 15).toISOString(),
      },
    }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.used ?? state['snapshot:fixture:continuous']?.metrics?.[0]?.remaining).toBe(66);
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.resetAt).toBe(new Date(2026, 6, 24, 9, 15).toISOString());
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.resetLabel).toMatch(/リセット/);

    // Simulate Grok re-capture after the usage sheet is gone.
    await background.handleMessage({
      type: 'CAPTURE_RESULT',
      providerId: 'fixture:continuous',
      snapshot: {
        providerId: 'fixture:continuous',
        displayName: 'Synthetic AI',
        capturedAt: new Date().toISOString(),
        source: 'user_taught',
        status: 'no_data',
        metrics: [],
        warningReason: 'Re-teach needed for: Weekly quota.',
        lastFailureReason: null,
      },
    });

    expect(state['snapshot:fixture:continuous']?.metrics).toHaveLength(1);
    expect(state['snapshot:fixture:continuous']?.metrics?.[0]?.used ?? state['snapshot:fixture:continuous']?.metrics?.[0]?.remaining).toBe(66);
    expect(state['runtimeState:fixture:continuous']?.status).toBe('warning');
  });

  it('starts the picker immediately when the new tab is already complete', async () => {
    (chrome.tabs.query as any) = vi.fn(async () => []);
    getTab.mockImplementation(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.test/usage',
      status: 'complete',
    }));
    const result = await background.startPicker('fixture:continuous');
    expect(result).toEqual({ started: true, tabId: 99 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendTabMessage).toHaveBeenCalledWith(99, expect.objectContaining({ type: 'START_PICKER' }));
  });

  it('GET_DASHBOARD marks stale providers without writing storage (no onChanged loop)', async () => {
    const setSpy = vi.fn(async (values: Record<string, unknown>) => Object.assign(state, values));
    (chrome.storage.local as unknown as { set: typeof setSpy }).set = setSpy;
    // Snapshot older than refreshIntervalMinutes * 2 (15m → 30m).
    state['snapshot:fixture:continuous'] = {
      providerId: 'fixture:continuous',
      displayName: 'Synthetic AI',
      capturedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      source: 'user_taught',
      status: 'ok',
      metrics: [],
      warningReason: null,
      lastFailureReason: null,
    };
    state['runtimeState:fixture:continuous'] = {
      providerId: 'fixture:continuous',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      status: 'ok',
      stale: false,
      confidence: 'taught',
      evidenceSummary: [],
      retryAfter: null,
      pageBinding: 'bound',
      errorLabel: null,
      consecutiveFailures: 0,
    };

    setSpy.mockClear();
    const first = await background.handleMessage({ type: 'GET_DASHBOARD' }) as {
      runtimeStates: Record<string, { status: string; stale: boolean }>;
    };
    const second = await background.handleMessage({ type: 'GET_DASHBOARD' }) as {
      runtimeStates: Record<string, { status: string; stale: boolean }>;
    };

    expect(first.runtimeStates['fixture:continuous']).toMatchObject({ status: 'stale', stale: true });
    expect(second.runtimeStates['fixture:continuous']).toMatchObject({ status: 'stale', stale: true });
    // Two dashboard reads must not persist runtimeStates (would re-enter via options onChanged).
    expect(setSpy).not.toHaveBeenCalled();
    // Stored status stays as-is (response-only stale overlay).
    expect(state['runtimeState:fixture:continuous'].status).toBe('ok');
  });

  it('refreshes permitted providers before a popup dashboard is shown', async () => {
    sendTabMessage.mockImplementation(async (tabId: number, message: { type: string }) => {
      if (message.type === 'CAPTURE_NOW') {
        await background.handleMessage({
          type: 'CAPTURE_RESULT',
          providerId: 'fixture:continuous',
          snapshot: {
            providerId: 'fixture:continuous',
            displayName: 'Synthetic AI',
            capturedAt: new Date().toISOString(),
            source: 'user_taught',
            status: 'ok',
            metrics: [],
            warningReason: null,
            lastFailureReason: null,
          },
        }, { tab: { id: tabId } } as chrome.runtime.MessageSender);
      }
      return { ok: true };
    });

    const result = await background.handleMessage({ type: 'REFRESH_DASHBOARD' });

    expect(result).toEqual({ refreshed: 1, skipped: 0, timedOut: 0 });
    // providerId pins the capture so a shared usage URL cannot write into another account's entry.
    expect(sendTabMessage).toHaveBeenCalledWith(5, expect.objectContaining({
      type: 'CAPTURE_NOW',
      providerId: 'fixture:continuous',
      requestId: expect.any(String),
    }));
  });

  it('never redirects an ordinary matching chat tab during automatic capture', async () => {
    state.providers[0] = {
      ...provider(),
      urlMatch: ['https://example.test/*'],
    };
    getTab.mockImplementation(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.test/chat',
      status: 'complete',
    }));
    updateTab.mockClear();
    sendTabMessage.mockClear();

    updated?.(55, { status: 'complete' }, { id: 55, url: 'https://example.test/chat' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(updateTab).not.toHaveBeenCalled();
    expect(sendTabMessage).not.toHaveBeenCalled();
  });

  it('uses a background usage tab instead of repurposing a matching chat tab for popup refresh', async () => {
    state.providers[0] = {
      ...provider(),
      urlMatch: ['https://example.test/*'],
    };
    (chrome.tabs.query as any) = vi.fn(async () => [{ id: 5, url: 'https://example.test/chat' }]);
    createTab.mockImplementation(async () => ({ id: 99, url: 'https://example.test/usage', status: 'complete' }));
    getTab.mockImplementation(async (tabId: number) => ({
      id: tabId,
      url: tabId === 99 ? 'https://example.test/usage' : 'https://example.test/chat',
      status: 'complete',
    }));
    sendTabMessage.mockImplementation(async (tabId: number, message: { type: string }) => {
      if (message.type === 'CAPTURE_NOW') {
        await background.handleMessage({
          type: 'CAPTURE_RESULT',
          providerId: 'fixture:continuous',
          snapshot: {
            providerId: 'fixture:continuous',
            displayName: 'Synthetic AI',
            capturedAt: new Date().toISOString(),
            source: 'user_taught',
            status: 'ok',
            metrics: [],
            warningReason: null,
            lastFailureReason: null,
          },
        }, { tab: { id: tabId } } as chrome.runtime.MessageSender);
      }
      return { ok: true };
    });
    updateTab.mockClear();

    const result = await background.handleMessage({ type: 'REFRESH_DASHBOARD' });

    expect(result).toEqual({ refreshed: 1, skipped: 0, timedOut: 0 });
    expect(createTab).toHaveBeenCalledWith({ url: 'https://example.test/usage', active: false });
    expect(updateTab).not.toHaveBeenCalledWith(5, expect.objectContaining({ url: 'https://example.test/usage' }));
  });

  it('does not capture when navigation lands off the usage entry (same-origin redirect)', async () => {
    state.providers[0] = {
      ...provider(),
      urlMatch: ['https://example.test/*'],
    };
    (chrome.tabs.query as any) = vi.fn(async () => [{ id: 5, url: 'https://example.test/chat' }]);
    // The tab is asked to go to /usage but the server keeps redirecting back to /chat, which the
    // broad urlMatch still accepts. Capture must not start there.
    getTab.mockImplementation(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.test/chat',
      status: 'complete',
    }));
    const executeScript = vi.fn(async () => []);
    (chrome as any).scripting.executeScript = executeScript;
    sendTabMessage.mockClear();

    const result = await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:continuous' }) as { started: boolean };

    expect(result.started).toBe(true);
    expect(updateTab).toHaveBeenCalledWith(5, expect.objectContaining({ url: 'https://example.test/usage' }));
    expect(executeScript).not.toHaveBeenCalled();
    expect(sendTabMessage).not.toHaveBeenCalledWith(5, expect.objectContaining({ type: 'CAPTURE_NOW' }));
  }, 15_000);

  function capturedSnapshot(metricIds: string[], capturedAt = new Date().toISOString()) {
    return {
      providerId: 'fixture:continuous',
      displayName: 'Synthetic AI',
      capturedAt,
      source: 'user_taught' as const,
      status: 'ok' as const,
      metrics: metricIds.map((id) => ({
        id,
        label: id,
        kind: 'percent' as const,
        unit: 'percent' as const,
        window: { id, label: id },
        used: null,
        remaining: 40,
        total: 100,
        resetAt: null,
        resetLabel: null,
        confidence: 'taught' as const,
        evidence: { value: '40%', label: id, reset: null, semanticSignals: [] as string[] },
      })),
      warningReason: null,
      lastFailureReason: null,
    };
  }

  function storedState(status: string, extra: Record<string, unknown> = {}) {
    return {
      providerId: 'fixture:continuous',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      status,
      stale: false,
      confidence: 'taught',
      evidenceSummary: [],
      retryAfter: null,
      pageBinding: 'bound',
      errorLabel: null,
      consecutiveFailures: 0,
      ...extra,
    };
  }

  const STATE_KEY = 'runtimeState:fixture:continuous';
  const SNAPSHOT_KEY = 'snapshot:fixture:continuous';

  it('refreshes the open usage tab even when a chat tab of the same site comes first', async () => {
    state.providers[0] = { ...provider(), urlMatch: ['https://example.test/*'] };
    (chrome.tabs.query as any) = vi.fn(async () => [
      { id: 5, url: 'https://example.test/chat' },
      { id: 6, url: 'https://example.test/usage' },
    ]);
    updateTab.mockClear();

    const result = await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:continuous' });

    expect(result).toMatchObject({ started: true, tabId: 6 });
    expect(updateTab).not.toHaveBeenCalled();
    expect(sendTabMessage).toHaveBeenCalledWith(6, expect.objectContaining({ type: 'CAPTURE_NOW' }));
  });

  describe('a usage view that is opened by the URL hash', () => {
    const usageUrl = 'https://example.test/new#settings/usage';

    beforeEach(() => {
      state.providers[0] = {
        ...provider(),
        url: usageUrl,
        urlMatch: ['https://example.test/*'],
        mode: 'taught',
        metrics: [metric('weekly', 'Weekly quota')],
      };
      state[SNAPSHOT_KEY] = capturedSnapshot(['weekly']);
      state[STATE_KEY] = storedState('ok');
    });

    const emptyRead = (url: string) => background.handleMessage({
      type: 'CAPTURE_RESULT',
      providerId: 'fixture:continuous',
      snapshot: { ...capturedSnapshot([]), status: 'no_data', warningReason: 'Re-teach needed for: Weekly quota.' },
    }, { tab: { id: 5, url } } as chrome.runtime.MessageSender);

    it('does not ask to re-teach because new chats were opened on the same path', async () => {
      for (let visit = 0; visit < 4; visit += 1) await emptyRead('https://example.test/new');
      expect(state[STATE_KEY]).toMatchObject({ status: 'ok', consecutiveFailures: 0 });
      expect(state[SNAPSHOT_KEY].metrics).toHaveLength(1);
    });

    it('still counts failed reads while the usage view is open', async () => {
      for (let visit = 0; visit < 3; visit += 1) await emptyRead(usageUrl);
      expect(state[STATE_KEY].status).toBe('needs_teaching');
    });

    it('opens the usage view before an explicit refresh reads the page', async () => {
      let current = 'https://example.test/new';
      (chrome.tabs.query as any) = vi.fn(async () => [{ id: 5, url: current, status: 'complete' }]);
      getTab.mockImplementation(async (tabId: number) => ({ id: tabId, url: current, status: 'complete' }));
      updateTab.mockImplementation(async (_tabId: number, change: { url?: string }) => { if (change.url) current = change.url; });

      await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:continuous' });

      expect(updateTab).toHaveBeenCalledWith(5, expect.objectContaining({ url: usageUrl }));
      expect(sendTabMessage).toHaveBeenCalledWith(5, expect.objectContaining({ type: 'CAPTURE_NOW' }));
    }, 15_000);
  });

  it('reports lost host access instead of leaving a refresh unanswered', async () => {
    state[SNAPSHOT_KEY] = capturedSnapshot(['weekly'], new Date(Date.now() - 60 * 60_000).toISOString());
    state[STATE_KEY] = storedState('ok');
    (chrome.permissions as any).contains = async () => false;
    sendTabMessage.mockClear();

    expect(await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:continuous' }))
      .toEqual({ started: false });
    expect(sendTabMessage).not.toHaveBeenCalled();
    // The old snapshot must not turn this into an ordinary "stale" row that hides Allow access.
    const dashboard = await background.handleMessage({ type: 'GET_DASHBOARD' }) as { runtimeStates: Record<string, { status: string }> };
    expect(dashboard.runtimeStates['fixture:continuous'].status).toBe('needs_permission');
  });

  it('says so when the page cannot be read at all', async () => {
    sendTabMessage.mockRejectedValue(new Error('no receiver'));
    (chrome as any).scripting.executeScript = vi.fn(async () => { throw new Error('error page'); });
    getTab.mockImplementation(async (tabId: number) => ({ id: tabId, url: 'https://example.test/usage', status: 'complete' }));

    await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:continuous' });

    expect(state[STATE_KEY]).toMatchObject({ status: 'error', errorLabel: expect.stringContaining('could not be read') });
  });

  it('does not ask to re-teach when the page was never read', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota')] };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await background.handleMessage({
        type: 'CAPTURE_FAILURE',
        providerId: 'fixture:continuous',
        reason: 'This page is signed in to a different account.',
      });
    }
    expect(state[STATE_KEY]).toMatchObject({ status: 'error', errorLabel: 'This page is signed in to a different account.' });
  });

  it('keeps the reason of a failed refresh visible when the stored values are old', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota')] };
    state[SNAPSHOT_KEY] = capturedSnapshot(['weekly'], new Date(Date.now() - 60 * 60_000).toISOString());
    state[STATE_KEY] = storedState('ok');
    const shown = async () => (await background.handleMessage({ type: 'GET_DASHBOARD' }) as {
      runtimeStates: Record<string, { status: string; errorLabel: string | null }>;
    }).runtimeStates['fixture:continuous'];
    expect((await shown()).status).toBe('stale');

    await background.handleMessage({ type: 'CAPTURE_FAILURE', providerId: 'fixture:continuous', reason: 'Sign in to the service, then refresh.' });
    // The popup lists "stale" as an ordinary row, which shows no reason.
    expect(await shown()).toMatchObject({ status: 'error', errorLabel: 'Sign in to the service, then refresh.' });
  });

  it('tells a signed-out user to sign in when Refresh all lands on another page', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota')] };
    (chrome.tabs.query as any) = vi.fn(async () => []);
    getTab.mockImplementation(async (tabId: number) => ({ id: tabId, url: 'https://example.test/login', status: 'complete' }));
    vi.useFakeTimers();
    try {
      const refreshing = background.handleMessage({ type: 'REFRESH_DASHBOARD' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await refreshing).toEqual({ refreshed: 0, skipped: 0, timedOut: 1 });
    } finally {
      vi.useRealTimers();
    }
    expect(state[STATE_KEY]).toMatchObject({ status: 'error', errorLabel: expect.stringContaining('Sign in') });
    expect(removeTab).toHaveBeenCalledWith(99);
  });

  it('keeps a reported read problem when only the settings are saved', async () => {
    state[SNAPSHOT_KEY] = capturedSnapshot(['weekly']);
    state[STATE_KEY] = storedState('needs_teaching', { errorLabel: 'Re-teach needed for: Weekly quota.', consecutiveFailures: 3 });

    await background.handleMessage({ type: 'UPSERT_PROVIDER', provider: { ...provider(), displayName: 'Renamed AI' }, permissionGranted: true });
    expect(state[STATE_KEY]).toMatchObject({ status: 'needs_teaching', consecutiveFailures: 3 });

    // A different page starts over: neither the old values nor the old problem belong to it.
    await background.handleMessage({ type: 'UPSERT_PROVIDER', provider: { ...provider(), url: 'https://example.test/other' }, permissionGranted: true });
    expect(state[SNAPSHOT_KEY]).toBeUndefined();
    expect(state[STATE_KEY]).toMatchObject({ status: 'never_seen', errorLabel: null });
  });

  it('replaces taught values with the tile after the provider was switched to a page tile', async () => {
    state.providers[0] = { ...provider(), mode: 'embed', metrics: [metric('weekly', 'Weekly quota')] };
    state[SNAPSHOT_KEY] = capturedSnapshot(['weekly']);
    state[STATE_KEY] = storedState('ok');
    for (let visit = 0; visit < 3; visit += 1) {
      await background.handleMessage({
        type: 'CAPTURE_RESULT',
        providerId: 'fixture:continuous',
        snapshot: { ...capturedSnapshot([]), source: 'page_only' },
      });
    }
    expect(state[SNAPSHOT_KEY]).toMatchObject({ source: 'page_only', metrics: [] });
    expect(state[STATE_KEY].status).toBe('ok');
  });

  it('drops the old values and the re-teach notice as soon as a page tile is saved', async () => {
    const taught = { ...provider(), mode: 'taught' as const, metrics: [metric('weekly', 'Weekly quota')] };
    state.providers[0] = taught;
    state[SNAPSHOT_KEY] = capturedSnapshot(['weekly']);
    state[STATE_KEY] = storedState('needs_teaching', { errorLabel: 'Re-teach needed for: Weekly quota.', consecutiveFailures: 3 });

    await background.handleMessage({ type: 'UPSERT_PROVIDER', provider: { ...taught, mode: 'embed' }, permissionGranted: true });
    expect(state[SNAPSHOT_KEY]).toBeUndefined();
    expect(state[STATE_KEY]).toMatchObject({ status: 'never_seen', errorLabel: null, consecutiveFailures: 0 });
  });

  it('keeps the values of the other metrics when one is deleted', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota'), metric('broken', 'Broken')] };
    state[SNAPSHOT_KEY] = { ...capturedSnapshot(['weekly']), status: 'warning', warningReason: 'Re-teach needed for: Broken.' };
    state[STATE_KEY] = storedState('warning', { errorLabel: 'Re-teach needed for: Broken.', consecutiveFailures: 1 });

    await background.handleMessage({ type: 'REMOVE_METRIC', providerId: 'fixture:continuous', metricId: 'broken' });
    expect(state[SNAPSHOT_KEY].metrics.map((item: { id: string }) => item.id)).toEqual(['weekly']);
    expect(state[SNAPSHOT_KEY].warningReason).toBeNull();
    expect(state[STATE_KEY]).toMatchObject({ status: 'ok', errorLabel: null, consecutiveFailures: 0 });

    // Without any taught value left, the provider is a page tile again instead of a failing read.
    await background.handleMessage({ type: 'REMOVE_METRIC', providerId: 'fixture:continuous', metricId: 'weekly' });
    expect(state.providers[0]).toMatchObject({ mode: 'auto', metrics: [] });
    expect(state[SNAPSHOT_KEY]).toBeUndefined();
    expect(state[STATE_KEY].status).toBe('never_seen');
  });

  it('keeps saying that a remaining value is only the page total after an unread metric is deleted', async () => {
    const snapshot = capturedSnapshot(['weekly']);
    snapshot.metrics[0]!.evidence.semanticSignals = ['headline-fallback'];
    const warning = 'Re-teach needed for: Broken. Used page total as a temporary fallback.';
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota'), metric('broken', 'Broken')] };
    state[SNAPSHOT_KEY] = { ...snapshot, status: 'warning', warningReason: warning, lastFailureReason: 'Unable to read: Broken.' };
    state[STATE_KEY] = storedState('needs_teaching', { errorLabel: warning, consecutiveFailures: 3 });

    await background.handleMessage({ type: 'REMOVE_METRIC', providerId: 'fixture:continuous', metricId: 'broken' });
    expect(state[SNAPSHOT_KEY]).toMatchObject({ status: 'warning', lastFailureReason: null });
    expect(state[SNAPSHOT_KEY].warningReason).toMatch(/^Used page total/);
    expect(state[STATE_KEY]).toMatchObject({ status: 'warning', consecutiveFailures: 0 });
    expect(state[STATE_KEY].errorLabel).toMatch(/^Used page total/);
  });

  it('retires a refresh moved to another tab and rejects the old tab result', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(123_456);
    (chrome.tabs.query as any) = vi.fn(async () => []);
    createTab.mockImplementation(async () => ({ id: 99, url: 'https://example.test/usage', status: 'loading' }));
    removeTab.mockClear();

    const firstRefresh = background.handleMessage({ type: 'REFRESH_DASHBOARD' });
    await vi.waitFor(() => expect(createTab).toHaveBeenCalled());

    (chrome.tabs.query as any) = vi.fn(async () => [
      { id: 5, active: true, url: 'https://example.test/usage', status: 'complete' },
    ]);
    const replacement = await background.handleMessage({
      type: 'REFRESH_PROVIDER',
      providerId: 'fixture:continuous',
    }) as { requestId: string };

    expect(removeTab).toHaveBeenCalledTimes(1);
    expect(removeTab).toHaveBeenCalledWith(99);
    const oldRequestId = `refresh-${(123_456).toString(36)}-1`;
    expect(replacement.requestId).not.toBe(oldRequestId);
    const snapshot = {
      providerId: 'fixture:continuous',
      displayName: 'Synthetic AI',
      capturedAt: '2026-08-23T12:00:00.000Z',
      source: 'user_taught' as const,
      status: 'ok' as const,
      metrics: [],
      warningReason: null,
      lastFailureReason: null,
    };

    expect(await background.handleMessage({
      type: 'CAPTURE_RESULT',
      providerId: 'fixture:continuous',
      requestId: oldRequestId,
      snapshot,
    }, { tab: { id: 99 } } as chrome.runtime.MessageSender)).toEqual({ ok: false, error: 'stale_capture_result' });
    expect(state['snapshot:fixture:continuous']).toBeUndefined();

    expect(await background.handleMessage({
      type: 'CAPTURE_RESULT',
      providerId: 'fixture:continuous',
      requestId: replacement.requestId,
      snapshot,
    }, { tab: { id: 5 } } as chrome.runtime.MessageSender)).toEqual({ ok: true });
    expect(state['snapshot:fixture:continuous']).toMatchObject({ providerId: 'fixture:continuous' });
    await firstRefresh;
  });

  it('validates provider and snapshot mutation messages before storage writes', async () => {
    const before = structuredClone(state.providers);
    const oversized = {
      ...provider(),
      metrics: Array.from({ length: 129 }, (_, index) => metric(`metric-${index}`, `Metric ${index}`)),
    };
    expect(await background.handleMessage({
      type: 'UPSERT_PROVIDER',
      provider: oversized,
      permissionGranted: true,
    } as unknown as RuntimeMessage)).toEqual({ saved: false, error: 'invalid_provider' });
    expect(state.providers).toEqual(before);

    const crossOrigin = {
      ...provider(),
      id: 'sample:cross-origin',
      urlMatch: ['https://other.example/*'],
    };
    expect(await background.handleMessage({
      type: 'APPLY_STARTER_PROVIDERS',
      providers: [crossOrigin],
    } as unknown as RuntimeMessage)).toMatchObject({ error: 'invalid_starter_providers' });
    expect(state.providers).toEqual(before);

    expect(await background.handleMessage({
      type: 'CAPTURE_RESULT',
      providerId: 'fixture:continuous',
      snapshot: {
        providerId: 'fixture:different',
        displayName: 'Synthetic AI',
        capturedAt: '2026-08-23T12:00:00.000Z',
        source: 'user_taught',
        status: 'ok',
        metrics: [],
        warningReason: null,
        lastFailureReason: null,
      },
    })).toEqual({ ok: false, error: 'invalid_capture_result' });
  });

  it('rejects staged metrics and reset anchors that exceed the stored schema bounds', async () => {
    state.providers[0].metrics = [metric('weekly', 'Weekly quota')];
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const oversized = metric('taught-long', 'Long selector');
    oversized.valueAnchor = { selectors: [`p#${'x'.repeat(2_100)}`], role: 'r'.repeat(161) };
    expect(await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: oversized,
      liveRead: { value: 10, used: null, remaining: 10, total: 100, unit: 'percent', evidence: '10%', semanticSignals: ['remaining'] },
    }, sender)).toMatchObject({ saved: false, error: 'invalid_metric' });
    expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender))
      .toEqual({ saved: false });
    // The provider stays readable with its earlier metric.
    const dashboard = await background.handleMessage({ type: 'GET_DASHBOARD' }) as { providers: ProviderConfig[] };
    expect(dashboard.providers).toHaveLength(1);
    expect(dashboard.providers[0]?.metrics.map((item) => item.metricId)).toEqual(['weekly']);
  });

  it('rejects an oversized reset anchor before it reaches storage', async () => {
    state.providers[0].metrics = [metric('weekly', 'Weekly quota')];
    (chrome.tabs.query as any) = vi.fn(async () => []);
    await background.startPicker('fixture:continuous', 'weekly', undefined, 'reset');
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    expect(await background.handleMessage({
      type: 'SAVE_RESET_ANCHOR',
      providerId: 'fixture:continuous',
      metricId: 'weekly',
      resetAnchor: { selectors: ['#reset'], tagName: `x-${'w'.repeat(100)}` },
    }, sender)).toMatchObject({ saved: false });
    const dashboard = await background.handleMessage({ type: 'GET_DASHBOARD' }) as { providers: ProviderConfig[] };
    expect(dashboard.providers).toHaveLength(1);
  });

  it('reports Done as not saved when the merged provider would no longer validate', async () => {
    state.providers[0].metrics = Array.from({ length: 128 }, (_, index) => metric(`m-${index}`, `Metric ${index}`));
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('one-too-many', 'One too many'),
      liveRead: { value: 10, used: null, remaining: 10, total: 100, unit: 'percent', evidence: '10%', semanticSignals: ['remaining'] },
    }, sender);
    expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender))
      .toEqual({ saved: false });
    const dashboard = await background.handleMessage({ type: 'GET_DASHBOARD' }) as { providers: ProviderConfig[] };
    expect(dashboard.providers).toHaveLength(1);
    expect(dashboard.providers[0]?.metrics).toHaveLength(128);
  });

  it('opens options by re-navigating an existing tab (zombie after extension reload)', async () => {
    const create = createTab;
    create.mockClear();
    const windowsUpdate = vi.fn(async () => undefined);
    (chrome as any).windows = { update: windowsUpdate };
    (chrome.tabs.query as any) = vi.fn(async () => [
      { id: 12, url: 'chrome-extension://test/options.html', windowId: 1, discarded: false },
    ]);
    (chrome.tabs.update as any) = updateTab;
    const result = await background.handleMessage({ type: 'OPEN_OPTIONS' });
    expect(result).toEqual({ opened: true, tabId: 12 });
    // Must set url every time so a dead post-reload options tab comes back to life.
    expect(updateTab).toHaveBeenCalledWith(12, expect.objectContaining({
      active: true,
      url: 'chrome-extension://test/options.html',
    }));
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a new options tab when none exist', async () => {
    createTab.mockClear();
    (chrome.tabs.query as any) = vi.fn(async () => []);
    const result = await background.handleMessage({ type: 'OPEN_OPTIONS' });
    expect(result).toEqual({ opened: true, tabId: 99 });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({
      url: 'chrome-extension://test/options.html',
      active: true,
    }));
  });

  it('opens options with provider deep-link when providerId is given', async () => {
    createTab.mockClear();
    (chrome.tabs.query as any) = vi.fn(async () => []);
    const result = await background.handleMessage({ type: 'OPEN_OPTIONS', providerId: 'sample:fable' });
    expect(result).toEqual({ opened: true, tabId: 99 });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({
      url: 'chrome-extension://test/options.html?provider=sample%3Afable',
      active: true,
    }));
  });

  it('re-navigates existing options tab with provider deep-link', async () => {
    const windowsUpdate = vi.fn(async () => undefined);
    (chrome as any).windows = { update: windowsUpdate };
    (chrome.tabs.query as any) = vi.fn(async () => [
      { id: 12, url: 'chrome-extension://test/options.html', windowId: 1, discarded: false },
    ]);
    (chrome.tabs.update as any) = updateTab;
    updateTab.mockClear();
    const result = await background.handleMessage({ type: 'OPEN_OPTIONS', providerId: 'custom:abc' });
    expect(result).toEqual({ opened: true, tabId: 12 });
    expect(updateTab).toHaveBeenCalledWith(12, expect.objectContaining({
      active: true,
      url: 'chrome-extension://test/options.html?provider=custom%3Aabc',
    }));
  });

  it('does not re-execute content.js after the teach session is already open', async () => {
    const executeScript = vi.fn(async () => []);
    (chrome as any).scripting.executeScript = executeScript;
    sendTabMessage.mockImplementation(async (_tabId: number, message: { type: string }) => {
      if (message.type === 'PING') return { ok: true };
      return { ok: true };
    });
    await openTeachSession();
    executeScript.mockClear();
    sendTabMessage.mockClear();
    // A second complete event (SPA / race) must not reinject or re-send START_PICKER.
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(executeScript).not.toHaveBeenCalled();
    expect(sendTabMessage).not.toHaveBeenCalledWith(99, expect.objectContaining({ type: 'START_PICKER' }));
  });

  it('drops a teach session whose picker is gone after a reload, so the tab captures again', async () => {
    const executeScript = vi.fn(async () => []);
    (chrome as any).scripting.executeScript = executeScript;
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: metric('weekly', 'Weekly quota') }, sender);
    // The worker was stopped while idle, then the user reloaded the teach tab without Done or
    // Cancel: the page has no content script until it is injected again, and no picker after it.
    vi.resetModules();
    background = await import('../src/background/index');
    await Promise.resolve();
    executeScript.mockClear();
    sendTabMessage.mockImplementation(async (_tabId: number, message: { type: string }) => {
      if (message.type === 'PING') {
        if (executeScript.mock.calls.length === 0) throw new Error('Receiving end does not exist');
        return { ok: true, pickerActive: false };
      }
      return { ok: true };
    });
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await vi.waitFor(() => expect(executeScript).toHaveBeenCalled());
    expect(Object.keys(sessionState)).toHaveLength(0);
    expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender))
      .toEqual({ saved: false });
  });

  it('keeps a teach session while its picker is still open on the page', async () => {
    const executeScript = vi.fn(async () => []);
    (chrome as any).scripting.executeScript = executeScript;
    await openTeachSession();
    executeScript.mockClear();
    sendTabMessage.mockImplementation(async (_tabId: number, message: { type: string }) => {
      if (message.type === 'PING') return { ok: true, pickerActive: true };
      return { ok: true };
    });
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(executeScript).not.toHaveBeenCalled();
    expect(Object.keys(sessionState)).toHaveLength(1);
  });

  it('re-teaches only the reset anchor and supports direct rename from options', async () => {
    state.providers[0].metrics = [metric('weekly', 'Weekly quota')];
    const renamed = await background.handleMessage({ type: 'RENAME_METRIC', providerId: 'fixture:continuous', metricId: 'weekly', label: 'Weekly remaining' }) as { renamed: boolean };
    expect(renamed.renamed).toBe(true);
    expect(state.providers[0].metrics[0].label).toBe('Weekly remaining');
    (chrome.tabs.query as any) = vi.fn(async () => []);
    await background.startPicker('fixture:continuous', 'weekly', undefined, 'reset');
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const resetAnchor = { selectors: ['#reset'], textFingerprint: '12345678' };
    await background.handleMessage({ type: 'SAVE_RESET_ANCHOR', providerId: 'fixture:continuous', metricId: 'weekly', resetAnchor }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state.providers[0].metrics[0]).toMatchObject({ label: 'Weekly remaining', resetAnchor });
    expect(sendTabMessage).toHaveBeenCalledWith(99, expect.objectContaining({ pickerMode: 'reset', metricId: 'weekly' }));
  });

  it('keeps distinct metricIds with the same label on Done (no silent label-merge overwrite)', async () => {
    // Pre-existing taught metric (e.g. first column already saved earlier).
    const rolling = metric('taught-rolling', 'ローリング利用量');
    rolling.valueAnchor = {
      selectors: ['#rolling-value'],
      tagName: 'span',
      nearbyLabel: 'ローリング利用量0%',
    };
    state.providers[0].metrics = [rolling];
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    // Second column mis-labeled as the same display name but with a new metricId
    // (the historical bug path that wiped the first metric's selectors).
    const colliding = metric('taught-weekly-mislabel', 'ローリング利用量');
    colliding.valueAnchor = {
      selectors: ['section > div:nth-of-type(2)'],
      tagName: 'div',
      nearbyLabel: 'ローリング利用量0%週間利用量0%',
    };
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: colliding,
      liveRead: { value: 0, used: 0, remaining: null, total: 100, unit: 'percent', evidence: '0%', semanticSignals: ['used'] },
    }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    const saved = state.providers[0].metrics as TaughtMetric[];
    expect(saved).toHaveLength(2);
    expect(saved.map((item) => item.metricId).sort()).toEqual(['taught-rolling', 'taught-weekly-mislabel']);
    const keptRolling = saved.find((item) => item.metricId === 'taught-rolling');
    expect(keptRolling?.valueAnchor?.selectors).toEqual(['#rolling-value']);
    expect(keptRolling?.valueAnchor?.tagName).toBe('span');
  });

  it('replaces an existing metric on re-teach when metricId matches', async () => {
    const original = metric('taught-rolling', 'ローリング利用量');
    original.valueAnchor = { selectors: ['#old'], tagName: 'span' };
    state.providers[0].metrics = [original];
    // Re-teach starts the picker for that metric id (options / popup "Re-teach").
    (chrome.tabs.query as any) = vi.fn(async () => []);
    await background.startPicker('fixture:continuous', 'taught-rolling');
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const reteach = metric('taught-rolling', 'ローリング利用量');
    reteach.valueAnchor = { selectors: ['#new'], tagName: 'span' };
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: reteach,
      liveRead: { value: 12, used: 12, remaining: null, total: 100, unit: 'percent', evidence: '12%', semanticSignals: ['used'] },
    }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    const saved = state.providers[0].metrics as TaughtMetric[];
    expect(saved).toHaveLength(1);
    expect(saved[0]?.metricId).toBe('taught-rolling');
    expect(saved[0]?.valueAnchor?.selectors).toEqual(['#new']);
  });

  function storedSnapshot(values: Record<string, number>) {
    return {
      providerId: 'fixture:continuous',
      displayName: 'Synthetic AI',
      capturedAt: '2026-07-16T00:00:00.000Z',
      source: 'user_taught',
      status: 'ok',
      metrics: Object.entries(values).map(([id, remaining]) => ({
        id,
        label: id,
        kind: 'percent',
        unit: 'percent',
        window: { id, label: id },
        used: null,
        remaining,
        total: 100,
        resetAt: null,
        resetLabel: null,
        confidence: 'taught',
        evidence: { value: `${remaining}%`, label: id, reset: null, semanticSignals: ['remaining'] },
      })),
      warningReason: null,
      lastFailureReason: null,
    };
  }

  function okRuntimeState() {
    return {
      providerId: 'fixture:continuous',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      status: 'ok',
      stale: false,
      confidence: 'taught',
      evidenceSummary: [],
      retryAfter: null,
      pageBinding: 'bound',
      errorLabel: null,
      consecutiveFailures: 0,
    };
  }

  describe('Fix tracking (teach every value again)', () => {
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const old = { ...metric('weekly', 'Weekly quota'), valueAnchor: { selectors: ['#old-weekly'] } };
    const oldValue = {
      id: 'weekly', label: 'Weekly quota', kind: 'percent', unit: 'percent', window: { id: 'weekly', label: 'Weekly quota' },
      used: null, remaining: 40, total: 100, resetAt: null, resetLabel: null, confidence: 'taught',
      evidence: { value: '40%', label: 'Weekly quota', reset: null, semanticSignals: [] },
    };

    beforeEach(async () => {
      state.providers = [{ ...provider(), mode: 'taught', metrics: [old, metric('rolling', 'Rolling quota')] }];
      await background.handleMessage({
        type: 'CAPTURE_RESULT',
        providerId: 'fixture:continuous',
        snapshot: {
          providerId: 'fixture:continuous', displayName: 'Synthetic AI', capturedAt: '2026-07-16T00:00:00.000Z',
          source: 'user_taught', status: 'ok', metrics: [oldValue], warningReason: null, lastFailureReason: null,
        },
      });
      (chrome.tabs.query as any) = vi.fn(async () => []);
      getTab.mockImplementation(async (tabId: number) => ({ id: tabId, url: 'https://example.test/usage', status: 'complete' }));
    });

    const start = () => background.handleMessage({ type: 'START_PICKER', providerId: 'fixture:continuous', replaceMetrics: true });
    const dashboard = () => background.handleMessage({ type: 'GET_DASHBOARD' }) as Promise<{
      providers: ProviderConfig[]; snapshots: Record<string, { metrics: Array<{ id: string; remaining: number }> } | null>;
    }>;

    it('keeps the settings and values until Done, also when the user cancels', async () => {
      const before = structuredClone(state);
      expect(await start()).toEqual({ started: true, tabId: 99 });
      await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: metric('monthly', 'Monthly quota') }, sender);
      expect(state).toEqual(before);
      await background.handleMessage({ type: 'CANCEL_TEACH', providerId: 'fixture:continuous' }, sender);
      expect(state).toEqual(before);
    });

    it('keeps them when the teach page cannot be opened', async () => {
      const before = structuredClone(state);
      createTab.mockResolvedValueOnce({});
      expect(await start()).toEqual({ started: false, reason: 'tab_create_failed' });
      expect(state).toEqual(before);
    });

    it('replaces every old value on Done, also after a service-worker restart', async () => {
      await start();
      vi.resetModules();
      background = await import('../src/background/index');
      await background.handleMessage({
        type: 'SAVE_METRIC',
        providerId: 'fixture:continuous',
        metric: metric('weekly', 'Weekly quota'),
        liveRead: { value: 62, used: null, remaining: 62, total: 100, unit: 'percent', evidence: '62%', semanticSignals: ['remaining'] },
      }, sender);
      expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender)).toEqual({ saved: true });
      const after = await dashboard();
      // The same generated id is not mistaken for a second element of the old set.
      expect(after.providers[0]!.metrics.map((item) => [item.metricId, item.valueAnchor?.selectors])).toEqual([['weekly', ['#weekly']]]);
      expect(after.snapshots['fixture:continuous']!.metrics.map((item) => [item.id, item.remaining])).toEqual([['weekly', 62]]);
    });

    it('does not show an old value under a value that was taught again but not read', async () => {
      await start();
      await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: metric('weekly', 'Weekly quota') }, sender);
      await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
      expect((await dashboard()).snapshots['fixture:continuous']).toBeNull();
    });
  });

  it('keeps earlier metric values on the dashboard when Done adds one more metric', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('a', 'A'), metric('b', 'B')] };
    state['snapshot:fixture:continuous'] = storedSnapshot({ a: 40, b: 50 });
    state['runtimeState:fixture:continuous'] = okRuntimeState();
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('c', 'C'),
      liveRead: { value: 60, used: null, remaining: 60, total: 100, unit: 'percent', evidence: '60%', semanticSignals: ['remaining'] },
    }, sender);
    await background.handleMessage({
      type: 'SAVE_METRIC',
      providerId: 'fixture:continuous',
      metric: metric('a', 'A'),
      liveRead: { value: 45, used: null, remaining: 45, total: 100, unit: 'percent', evidence: '45%', semanticSignals: ['remaining'] },
    }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    const values = Object.fromEntries((state['snapshot:fixture:continuous'].metrics as Array<{ id: string; remaining: number }>)
      .map((item) => [item.id, item.remaining]));
    expect(values).toEqual({ a: 45, b: 50, c: 60 });
  });

  it('keeps the dashboard values when Done re-teaches only a reset anchor', async () => {
    state.providers[0] = { ...provider(), mode: 'taught', metrics: [metric('weekly', 'Weekly quota')] };
    state['snapshot:fixture:continuous'] = storedSnapshot({ weekly: 62 });
    state['runtimeState:fixture:continuous'] = okRuntimeState();
    (chrome.tabs.query as any) = vi.fn(async () => []);
    await background.startPicker('fixture:continuous', 'weekly', undefined, 'reset');
    updated?.(99, { status: 'complete' }, { id: 99, url: 'https://example.test/usage' } as chrome.tabs.Tab);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    await background.handleMessage({ type: 'SAVE_RESET_ANCHOR', providerId: 'fixture:continuous', metricId: 'weekly', resetAnchor: { selectors: ['#reset'] } }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state['runtimeState:fixture:continuous'].status).not.toBe('never_seen');
    expect(state['snapshot:fixture:continuous'].metrics[0].remaining).toBe(62);
  });

  it('keeps sibling values whose generated metricId collides as separate metrics', async () => {
    // Two rows whose labels and selectors differ only by digits hash to the same generated id.
    const earlier = metric('taught-collide', 'GPT');
    earlier.valueAnchor = { selectors: ['li:nth-of-type(1) > span:nth-of-type(2)'] };
    state.providers[0].metrics = [earlier];
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const sibling = metric('taught-collide', 'GPT');
    sibling.valueAnchor = { selectors: ['li:nth-of-type(3) > span:nth-of-type(2)'] };
    const third = metric('taught-collide', 'GPT');
    third.valueAnchor = { selectors: ['li:nth-of-type(5) > span:nth-of-type(2)'] };
    const liveRead = { value: 5, used: null, remaining: 5, total: 100, unit: 'percent' as const, evidence: '5%', semanticSignals: ['remaining'] };
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: sibling, liveRead }, sender);
    const reply = await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: third, liveRead }, sender) as { metrics: TaughtMetric[] };
    expect(reply.metrics).toHaveLength(2);
    // Clicking the same element again replaces its staged entry instead of adding a third.
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: { ...sibling }, liveRead }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    const saved = state.providers[0].metrics as TaughtMetric[];
    expect(saved).toHaveLength(3);
    expect(new Set(saved.map((item) => item.metricId)).size).toBe(3);
    expect(saved.find((item) => item.metricId === 'taught-collide')?.valueAnchor?.selectors).toEqual(['li:nth-of-type(1) > span:nth-of-type(2)']);
    expect(saved.map((item) => item.valueAnchor?.selectors[0]).sort()).toEqual([
      'li:nth-of-type(1) > span:nth-of-type(2)',
      'li:nth-of-type(3) > span:nth-of-type(2)',
      'li:nth-of-type(5) > span:nth-of-type(2)',
    ]);
  });

  it('keeps the distinct id of an element after the row that took the base id is removed', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const first = metric('taught-collide', 'GPT');
    first.valueAnchor = { selectors: ['li:nth-of-type(1) > span:nth-of-type(2)'] };
    const third = metric('taught-collide', 'GPT');
    third.valueAnchor = { selectors: ['li:nth-of-type(3) > span:nth-of-type(2)'] };
    const liveRead = { value: 5, used: null, remaining: 5, total: 100, unit: 'percent' as const, evidence: '5%', semanticSignals: ['remaining'] };
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: first, liveRead }, sender);
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: third, liveRead }, sender);
    await background.handleMessage({ type: 'REMOVE_METRIC', providerId: 'fixture:continuous', metricId: 'taught-collide' }, sender);
    // Clicking the third row again must replace its staged entry, not add it a second time.
    const reply = await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: { ...third }, liveRead }, sender) as { metrics: TaughtMetric[] };
    expect(reply.metrics).toHaveLength(1);
    expect(reply.metrics[0]?.valueAnchor?.selectors).toEqual(['li:nth-of-type(3) > span:nth-of-type(2)']);
  });

  it('keeps two selectorless elements with different fingerprints as separate metrics', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const left = metric('taught-collide', 'GPT');
    left.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'aaaa1111' };
    const right = metric('taught-collide', 'GPT');
    right.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'bbbb2222' };
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: left }, sender);
    const reply = await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: right }, sender) as { metrics: TaughtMetric[] };
    expect(reply.metrics).toHaveLength(2);
    expect(new Set(reply.metrics.map((item) => item.metricId)).size).toBe(2);
  });

  it('treats a selectorless element whose nearby number changed as the same element', async () => {
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const before = metric('taught-collide', 'GPT');
    before.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'aaaa1111', nearbyLabel: 'Weekly 42% used' };
    const after = metric('taught-collide', 'GPT');
    after.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'aaaa1111', nearbyLabel: 'Weekly 43% used' };
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: before }, sender);
    const reply = await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: after }, sender) as { metrics: TaughtMetric[] };
    expect(reply.metrics).toHaveLength(1);
    expect(reply.metrics[0]?.valueAnchor?.nearbyLabel).toBe('Weekly 43% used');
  });

  it('re-teaching a saved selectorless element after its number changed replaces it', async () => {
    const saved = metric('taught-collide', 'GPT');
    saved.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'aaaa1111', nearbyLabel: 'Weekly 42% used' };
    state.providers[0].metrics = [saved];
    await openTeachSession();
    const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
    const again = metric('taught-collide', 'GPT');
    again.valueAnchor = { selectors: [], tagName: 'span', textFingerprint: 'aaaa1111', nearbyLabel: 'Weekly 1,5% used' };
    await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: again }, sender);
    await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    expect(state.providers[0].metrics).toHaveLength(1);
  });

  it('teaching the same element again in a later session replaces the earlier copy', async () => {
    const earlier = metric('taught-collide', 'GPT');
    earlier.valueAnchor = { selectors: ['li:nth-of-type(1) > span:nth-of-type(2)'] };
    state.providers[0].metrics = [earlier];
    const sibling = metric('taught-collide', 'GPT');
    sibling.valueAnchor = { selectors: ['li:nth-of-type(3) > span:nth-of-type(2)'] };
    const liveRead = { value: 5, used: null, remaining: 5, total: 100, unit: 'percent' as const, evidence: '5%', semanticSignals: ['remaining'] };
    for (let round = 0; round < 2; round += 1) {
      await openTeachSession();
      const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
      await background.handleMessage({ type: 'SAVE_METRIC', providerId: 'fixture:continuous', metric: { ...sibling }, liveRead }, sender);
      await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender);
    }
    expect(state.providers[0].metrics).toHaveLength(2);
  });

  describe('multi-account providers on one usage URL', () => {
    // Synthetic identities only — never a real account address.
    const IDENTITY_A = 'person-a@example.com';
    const IDENTITY_B = 'person-b@example.com';

    function secondAccount(): ProviderConfig {
      return { ...provider(), id: 'fixture:account-b', accountLabel: 'B', order: 1 };
    }

    async function teachIdentity(providerId: string, text: string): Promise<void> {
      await background.handleMessage({
        type: 'SAVE_ACCOUNT_ANCHOR',
        providerId,
        accountAnchor: { selector: ':root > :nth-child(2) > :nth-child(1)' },
        text,
      }, { tab: { id: 5 } } as chrome.runtime.MessageSender);
    }

    it('offers every entry registered for the shared URL as a candidate', async () => {
      state.providers = [provider(), secondAccount()];
      const context = await background.handleMessage(
        { type: 'GET_PROVIDER_CONTEXT', url: 'https://example.test/usage' },
        { tab: { id: 5 } } as chrome.runtime.MessageSender,
      ) as { candidates: ProviderConfig[] };
      expect(context.candidates.map((item) => item.id)).toEqual(['fixture:continuous', 'fixture:account-b']);
    });

    it('stores only a hash of the taught identity, never the text', async () => {
      state.providers = [provider(), secondAccount()];
      const saved = await background.handleMessage({
        type: 'SAVE_ACCOUNT_ANCHOR',
        providerId: 'fixture:account-b',
        accountAnchor: { selector: ':root > :nth-child(2) > :nth-child(1)' },
        text: IDENTITY_B,
      }, { tab: { id: 5 } } as chrome.runtime.MessageSender);
      expect(saved).toEqual({ saved: true });
      const stored = (state.providers as ProviderConfig[]).find((item) => item.id === 'fixture:account-b');
      expect(stored?.accountKeyHash).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(state)).not.toContain(IDENTITY_B);
    });

    it('rejects an account anchor carrying page text even when a runtime sender bypasses TypeScript', async () => {
      state.providers = [provider(), secondAccount()];
      const malicious = {
        type: 'SAVE_ACCOUNT_ANCHOR',
        providerId: 'fixture:account-b',
        accountAnchor: {
          selector: ':root > :nth-child(2) > :nth-child(1)',
          nearbyLabel: IDENTITY_B,
        },
        text: IDENTITY_B,
      } as unknown as RuntimeMessage;

      expect(await background.handleMessage(malicious, { tab: { id: 5 } } as chrome.runtime.MessageSender))
        .toEqual({ saved: false });
      expect(JSON.stringify(state)).not.toContain(IDENTITY_B);
    });

    it('resolves the shared URL to the account currently signed in', async () => {
      state.providers = [provider(), secondAccount()];
      await teachIdentity('fixture:continuous', IDENTITY_A);
      await teachIdentity('fixture:account-b', IDENTITY_B);
      const readings = [
        { providerId: 'fixture:continuous', text: IDENTITY_B },
        { providerId: 'fixture:account-b', text: IDENTITY_B },
      ];
      expect(await background.handleMessage({ type: 'RESOLVE_ACCOUNT', readings }))
        .toEqual({ providerId: 'fixture:account-b' });
    });

    it('refuses to guess when the page shows an unknown account', async () => {
      state.providers = [provider(), secondAccount()];
      await teachIdentity('fixture:continuous', IDENTITY_A);
      await teachIdentity('fixture:account-b', IDENTITY_B);
      const resolved = await background.handleMessage({
        type: 'RESOLVE_ACCOUNT',
        readings: [{ providerId: 'fixture:continuous', text: 'person-c@example.com' }],
      });
      expect(resolved).toEqual({ providerId: null });
    });

    it('keeps a container-pinned entry out of another container', async () => {
      state.providers = [
        { ...provider(), cookieStoreId: 'firefox-container-1' },
        { ...secondAccount(), cookieStoreId: 'firefox-container-2' },
      ];
      const context = await background.handleMessage(
        { type: 'GET_PROVIDER_CONTEXT', url: 'https://example.test/usage' },
        { tab: { id: 5, cookieStoreId: 'firefox-container-2' } } as unknown as chrome.runtime.MessageSender,
      ) as { candidates: ProviderConfig[] };
      expect(context.candidates.map((item) => item.id)).toEqual(['fixture:account-b']);
    });

    it('pins an explicit refresh to the entry it was requested for', async () => {
      state.providers = [provider(), secondAccount()];
      sendTabMessage.mockClear();
      await background.handleMessage({ type: 'REFRESH_PROVIDER', providerId: 'fixture:account-b' });
      expect(sendTabMessage).toHaveBeenCalledWith(5, expect.objectContaining({
        type: 'CAPTURE_NOW',
        providerId: 'fixture:account-b',
        requestId: expect.any(String),
      }));
    });

    it('lets Done finish a session where only the account was taught', async () => {
      await openTeachSession();
      const sender = { tab: { id: 99 } } as chrome.runtime.MessageSender;
      await background.handleMessage({
        type: 'SAVE_ACCOUNT_ANCHOR',
        providerId: 'fixture:continuous',
        accountAnchor: { selector: ':root > :nth-child(2) > :nth-child(1)' },
        text: IDENTITY_A,
      }, sender);
      expect(await background.handleMessage({ type: 'DONE_TEACH', providerId: 'fixture:continuous' }, sender))
        .toEqual({ saved: true });
    });
  });
});
