import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/shared/i18n';
import type { ProviderConfig } from '../src/shared/schema';
import catalog from '../src/locales/catalog.json';
import en from '../src/locales/en.json';

const sendMessage = vi.fn();

vi.mock('../src/shared/runtime', () => ({ sendMessage: (message: unknown) => sendMessage(message) }));

const provider: ProviderConfig = {
  schema: 'many-ai-usage.provider.v1',
  id: 'fabrikam',
  displayName: 'Fabrikam Chat',
  url: 'https://chat.example.com/usage',
  urlMatch: ['https://chat.example.com/usage*'],
  mode: 'taught',
  displayEnabled: true,
  refreshIntervalMinutes: 15,
  metrics: [{ metricId: 'weekly', label: 'Weekly quota', kind: 'percent', unit: 'percent', interpretation: 'remaining_percent', enabled: true, valueAnchor: { selectors: ['#weekly'] } }],
  createdAt: '2026-07-16T00:00:00.000Z',
  updatedAt: '2026-07-16T00:00:00.000Z',
  order: 0,
};

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === 'GET_DASHBOARD') {
      return { providers: [provider], snapshots: { fabrikam: null }, runtimeStates: { fabrikam: { status: 'ok', confidence: 'taught', evidenceSummary: [] } } };
    }
    return { started: true };
  });
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ version: '0.0.0' }), getURL: (path: string) => `chrome-extension://test/${path}` },
    storage: {
      local: { get: async () => ({ uiLocale: 'en' }) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: { create: vi.fn(), getCurrent: async () => undefined },
    permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true) },
  });
  vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(url.endsWith('/catalog.json') ? catalog : en)));
  document.body.innerHTML = '<div id="app"></div>';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = '';
});

async function openOptions(): Promise<HTMLElement> {
  await import('../src/options/main');
  return vi.waitFor(() => {
    const list = document.querySelector<HTMLElement>('.taught-metrics');
    if (!list) throw new Error('settings not rendered yet');
    return document.querySelector<HTMLElement>('.main-panel')!;
  });
}

const t = createTranslator(en);

function press(root: HTMLElement, label: string): void {
  const button = [...root.querySelectorAll('button')].find((item) => item.textContent === label);
  if (!button) throw new Error(`no button: ${label}`);
  button.click();
}

const sent = (type: string) => sendMessage.mock.calls.map(([message]) => message).filter((message) => message.type === type);

describe('settings page', () => {
  it('starts Fix tracking without clearing anything first', async () => {
    const page = await openOptions();
    press(page, t('options.fixTracking'));
    await vi.waitFor(() => expect(sent('START_PICKER')).toHaveLength(1));
    expect(sent('START_PICKER')[0]).toMatchObject({ providerId: 'fabrikam', replaceMetrics: true });
    // Everything else the page sent only reads or records the granted access.
    const others = sendMessage.mock.calls.map(([message]) => message.type).filter((type) => type !== 'START_PICKER');
    expect(new Set(others)).toEqual(new Set(['GET_DASHBOARD', 'SYNC_PERMISSION']));
  });

  it('asks before one tracked value is deleted', async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const metrics = (await openOptions()).querySelector<HTMLElement>('.taught-metrics')!;
    press(metrics, t('common.delete'));
    expect(confirm).toHaveBeenCalledWith(t('options.deleteConfirm', { name: 'Weekly quota' }));
    expect(sent('REMOVE_METRIC')).toHaveLength(0);
    confirm.mockReturnValue(true);
    press(metrics, t('common.delete'));
    await vi.waitFor(() => expect(sent('REMOVE_METRIC')).toEqual([{ type: 'REMOVE_METRIC', providerId: 'fabrikam', metricId: 'weekly' }]));
  });

  it('does not mark a read count without a limit as uncaptured', async () => {
    const value = { id: 'weekly', label: 'Weekly', window: { label: 'Weekly' }, unit: 'credits', used: 400, remaining: null, total: null };
    sendMessage.mockImplementation(async () => ({
      providers: [provider],
      snapshots: { fabrikam: { capturedAt: provider.updatedAt, metrics: [value] } },
      runtimeStates: { fabrikam: { status: 'ok', confidence: 'taught', evidenceSummary: [] } },
    }));
    await openOptions();
    expect(document.querySelector('.sidebar-provider-main small')?.textContent).toBe(t('status.ok'));
  });

  it('does not present the stale guide as an automatic refresh', async () => {
    const page = await openOptions();
    const input = page.querySelector<HTMLInputElement>('input[type="number"]')!;
    expect(input.closest('label')!.textContent).toBe('Shown as stale after (guide, minutes)');
    const help = document.getElementById(input.getAttribute('aria-describedby')!)!;
    // Values turn stale after twice the number, see isStale.
    expect(help.textContent).toBe('Values are not refreshed automatically. Once twice this time (30 minutes) has passed since a value was read, it is shown as stale.');
    input.value = '20';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(help.textContent).toContain('(40 minutes)'));
  });
});
