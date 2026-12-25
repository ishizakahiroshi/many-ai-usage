import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modeForSave, providerSaved, starterApplyFailed } from '../src/options/responses';

describe('options response handling', () => {
  it('treats only an explicit saved:true reply as a successful save', () => {
    expect(providerSaved({ saved: true })).toBe(true);
    expect(providerSaved({ saved: false, error: 'invalid_provider' })).toBe(false);
    expect(providerSaved({ error: 'synthetic failure' })).toBe(false);
    expect(providerSaved(undefined)).toBe(false);
    expect(providerSaved(null)).toBe(false);
  });

  it('reports a rejected starter import as a failure instead of "already registered"', () => {
    expect(starterApplyFailed({ added: [], skipped: [], replaced: [], error: 'invalid_starter_providers' })).toBe(true);
    expect(starterApplyFailed({ error: 'synthetic failure' })).toBe(true);
    expect(starterApplyFailed(undefined)).toBe(true);
    expect(starterApplyFailed({ added: [], skipped: ['sample:one'], replaced: [] })).toBe(false);
    expect(starterApplyFailed({ added: ['sample:one'], skipped: [], replaced: [] })).toBe(false);
  });

  it('keeps the stored mode on Save unless the user changed the mode in this edit', () => {
    // Teach Done stored 'taught' while the dirty draft still says 'auto'.
    expect(modeForSave('auto', false, 'taught')).toBe('taught');
    expect(modeForSave('embed', true, 'taught')).toBe('embed');
    // New providers have no stored mode yet.
    expect(modeForSave('auto', false, undefined)).toBe('auto');
  });
});

describe('asking for host access from the settings page', () => {
  // Firefox accepts permissions.request only while the click is being handled, and that ends at
  // the first await. So the request has to be made before any other browser call.
  let requestedDuringClick: boolean[];
  let handlingClick: boolean;
  const sent: Array<{ type: string; permissionGranted?: boolean; granted?: boolean }> = [];
  const registered = {
    schema: 'many-ai-usage.provider.v1', id: 'fabrikam', displayName: 'Fabrikam Chat', url: 'https://chat.example.com/usage',
    urlMatch: ['https://chat.example.com/usage*'], mode: 'auto', displayEnabled: true, refreshIntervalMinutes: 15, metrics: [],
    createdAt: '2026-07-16T00:00:00.000Z', updatedAt: '2026-07-16T00:00:00.000Z', order: 0,
  };

  beforeEach(() => {
    requestedDuringClick = [];
    handlingClick = false;
    sent.length = 0;
    const messages = { 'common.save': 'Save', 'options.trackElement': 'Track', 'options.newProvider': 'New' };
    vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(url.endsWith('catalog.json')
      ? { defaultLocale: 'en', locales: { en: { label: 'English', file: 'en.json' } } }
      : messages)));
    vi.stubGlobal('chrome', {
      runtime: {
        getManifest: () => ({ version: '0.0.0' }),
        getURL: (path: string) => `https://extension.example.com/${path}`,
        sendMessage: async (message: { type: string }) => {
          sent.push(message);
          if (message.type === 'GET_DASHBOARD') {
            return {
              providers: [registered],
              snapshots: {},
              runtimeStates: { fabrikam: { status: 'never_seen', confidence: 'none', evidenceSummary: [], errorLabel: null } },
            };
          }
          return message.type === 'UPSERT_PROVIDER' ? { saved: true } : { started: true };
        },
      },
      storage: { local: { get: async () => ({}), set: async () => undefined }, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
      tabs: { getCurrent: async () => undefined },
      permissions: {
        contains: async () => false,
        request: async () => { requestedDuringClick.push(handlingClick); return handlingClick; },
      },
    });
    document.body.innerHTML = '<div id="app"></div>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    document.body.innerHTML = '';
  });

  async function button(label: string): Promise<HTMLButtonElement> {
    return vi.waitFor(() => {
      const found = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes(label) && !item.disabled);
      if (!found) throw new Error(`${label} is not ready`);
      return found;
    });
  }

  function click(target: HTMLButtonElement): void {
    handlingClick = true;
    target.click();
    handlingClick = false;
  }

  it('asks while the Save click is still being handled', async () => {
    await import('../src/options/main');
    const name = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('.form-section input');
      if (!input) throw new Error('form is not ready');
      return input;
    });
    name.value = 'Fabrikam';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    click(await button('Save'));
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: 'UPSERT_PROVIDER', permissionGranted: true })));
    expect(requestedDuringClick).toEqual([true]);
  });

  it('asks while the Track click is still being handled', async () => {
    await import('../src/options/main');
    click(await button('Track'));
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: 'START_PICKER' })));
    expect(requestedDuringClick).toEqual([true]);
  });
});
