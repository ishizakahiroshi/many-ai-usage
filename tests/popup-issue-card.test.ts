import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMessage = vi.fn();

vi.mock('../src/shared/runtime', () => ({ sendMessage: (message: unknown) => sendMessage(message) }));
vi.mock('../src/shared/i18n', () => ({
  initI18n: async () => ({ t: (key: string) => key, locale: 'en', catalog: null }),
  listLocales: () => [],
  setStoredUiLocale: async () => undefined,
  UI_LOCALE_STORAGE_KEY: 'uiLocale',
}));

const dashboard = {
  providers: [{ id: 'fabrikam', displayName: 'Fabrikam Chat', url: 'https://chat.example.com/usage', metrics: [] }],
  snapshots: {},
  runtimeStates: { fabrikam: { status: 'needs_permission', confidence: 'low' } },
};

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === 'GET_DASHBOARD') return dashboard;
    if (message.type === 'OPEN_OPTIONS') return { opened: true, tabId: 1 };
    return undefined;
  });
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ version: '0.0.0' }), getURL: (path: string) => `chrome-extension://test/${path}` },
    storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    tabs: { create: vi.fn() },
    permissions: { contains: vi.fn(async () => false), request: vi.fn(async () => false) },
  });
  document.body.innerHTML = '<div id="app"></div>';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = '';
});

async function openIssueCard(): Promise<HTMLElement> {
  await import('../src/popup/main');
  const toggle = await vi.waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('.issues-toggle');
    if (!button) throw new Error('issues toggle not rendered yet');
    return button;
  });
  toggle.click();
  return vi.waitFor(() => {
    const card = document.querySelector<HTMLElement>('.issue-card');
    if (!card) throw new Error('issue card not rendered yet');
    return card;
  });
}

function buttonLabels(card: HTMLElement): string[] {
  return [...card.querySelectorAll('button')].map((button) => button.textContent ?? '');
}

describe('popup issue card for a refresh that did not read the page', () => {
  it('shows the latest reason, not the warning of an older reading', async () => {
    sendMessage.mockImplementation(async (message: { type: string }) => (message.type === 'GET_DASHBOARD' ? {
      ...dashboard,
      snapshots: { fabrikam: { metrics: [], warningReason: 'Older warning', lastFailureReason: null } },
      runtimeStates: { fabrikam: { status: 'error', confidence: 'taught', errorLabel: 'Sign in first' } },
    } : undefined));
    const card = await openIssueCard();
    expect(card.querySelector('p')?.textContent).toBe('Sign in first');
  });
});

describe('popup row of a provider whose last refresh failed', () => {
  const value = {
    id: 'weekly', label: 'Weekly', kind: 'percent', unit: 'percent', window: { id: 'weekly', label: 'Weekly' },
    used: null, remaining: 40, total: 100, resetAt: null, resetLabel: null, confidence: 'taught',
    evidence: { value: '40%', label: 'Weekly', reset: null, semanticSignals: [] },
  };
  const row = async (state: Record<string, unknown>, lastFailureReason: string | null = null) => {
    sendMessage.mockImplementation(async (message: { type: string }) => (message.type === 'GET_DASHBOARD' ? {
      ...dashboard,
      snapshots: { fabrikam: { capturedAt: '2026-07-16T00:00:00.000Z', metrics: [value], warningReason: null, lastFailureReason } },
      runtimeStates: { fabrikam: { confidence: 'taught', lastFailureAt: null, ...state } },
    } : undefined));
    await import('../src/popup/main');
    return vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('.provider-row');
      if (!found) throw new Error('row not rendered yet');
      return found;
    });
  };

  it('keeps the last value and says why the refresh failed', async () => {
    const found = await row({ status: 'error', errorLabel: 'Sign in first', lastFailureAt: '2026-07-16T01:00:00.000Z' });
    expect(found.querySelector('.mini-metric strong')?.textContent).toBe('40%');
    expect(found.querySelector('.row-problem')?.textContent).toBe('popup.refreshFailed Sign in first');
    expect(document.querySelector('.issues-toggle')).toBeNull();
  });

  it('also when the page opened but the taught value was not on it', async () => {
    const found = await row({ status: 'stale', errorLabel: 'Open the usage page', lastFailureAt: '2026-07-16T01:00:00.000Z' });
    expect(found.querySelector('.row-problem')?.textContent).toContain('Open the usage page');
  });

  it('shows a partial read warning alongside the values that were read', async () => {
    const found = await row({ status: 'warning', lastFailureAt: '2026-07-16T00:00:00.000Z' }, 'Unable to read: Daily.');
    expect(found.querySelector('.mini-metric strong')?.textContent).toBe('40%');
    expect(found.querySelector('.row-problem')?.textContent).toBe('Unable to read: Daily.');
  });

  it('shows the stale status with the age of the last reading', async () => {
    const found = await row({ status: 'stale' });
    expect(found.querySelector('.provider-name-copy')?.textContent).toContain('stale');
  });

  it('says nothing about a failure that a later reading has settled', async () => {
    const found = await row({ status: 'warning', errorLabel: 'Page total only', lastFailureAt: '2026-07-15T00:00:00.000Z' });
    expect(found.querySelector('.row-problem')).toBeNull();
  });
});

describe('popup page', () => {
  it('declares the display language, so a screen reader does not read Japanese as English', async () => {
    document.documentElement.lang = '';
    await openIssueCard();
    expect(document.documentElement.lang).toBe('en');
    expect(document.querySelector('.provider-list')?.getAttribute('aria-label')).toBe('popup.providerList');
  });
});

describe('popup track button', () => {
  it('asks for host access while the click is still being handled', async () => {
    // Firefox refuses permissions.request after the first await of a click handler.
    let handlingClick = false;
    const request = vi.fn(async () => handlingClick);
    (chrome.permissions as unknown as { request: typeof request }).request = request;
    sendMessage.mockImplementation(async (message: { type: string }) => {
      if (message.type === 'GET_DASHBOARD') return { ...dashboard, runtimeStates: { fabrikam: { status: 'never_seen', confidence: 'none' } } };
      return { started: false, reason: 'tab_create_failed' };
    });
    const card = await openIssueCard();
    const track = [...card.querySelectorAll('button')].find((button) => button.textContent === 'popup.track')!;
    handlingClick = true;
    track.click();
    handlingClick = false;
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'START_PICKER' })));
    expect(await request.mock.results[0]!.value).toBe(true);
  });
});

describe('popup Fix tracking button', () => {
  it('starts teaching without clearing the current settings first', async () => {
    (chrome.permissions as unknown as { request: unknown }).request = vi.fn(async () => true);
    sendMessage.mockImplementation(async (message: { type: string }) => {
      if (message.type === 'GET_DASHBOARD') return { ...dashboard, runtimeStates: { fabrikam: { status: 'needs_teaching', confidence: 'taught' } } };
      return { started: false, reason: 'tab_create_failed' };
    });
    const card = await openIssueCard();
    [...card.querySelectorAll('button')].find((button) => button.textContent === 'popup.fixTracking')!.click();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'START_PICKER', replaceMetrics: true })));
    expect(new Set(sendMessage.mock.calls.map(([message]) => message.type))).toEqual(new Set(['GET_DASHBOARD', 'SYNC_PERMISSION', 'START_PICKER']));
  });
});

describe('popup issue card for a provider that needs permission', () => {
  it('offers no delete button, so one click cannot drop taught values and account marks', async () => {
    const card = await openIssueCard();
    expect(buttonLabels(card)).not.toContain('common.delete');
  });

  it('offers Allow access but no Capture, which could not read anything yet', async () => {
    const labels = buttonLabels(await openIssueCard());
    expect(labels).toContain('popup.allowAccess');
    expect(labels).not.toContain('popup.capture');
  });

  it('sends the user to that provider in settings, where deleting asks for confirmation', async () => {
    const card = await openIssueCard();
    const settings = [...card.querySelectorAll('button')].find((button) => button.textContent === 'popup.settings');
    expect(settings).toBeDefined();
    settings!.click();
    await vi.waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith({ type: 'OPEN_OPTIONS', providerId: 'fabrikam' });
    });
    expect(sendMessage.mock.calls.some(([message]) => (message as { type: string }).type === 'DELETE_PROVIDER')).toBe(false);
  });
});
