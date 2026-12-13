import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openOptionsFromPopup } from '../src/popup/open-options';

interface FakeTab {
  id: number;
  url: string;
  active: boolean;
  windowId: number;
  discarded?: boolean;
  status?: string;
}

function createFakeTabs(initial: FakeTab[] = []) {
  let nextId = initial.reduce((max, tab) => Math.max(max, tab.id), 0) + 1;
  const tabs: FakeTab[] = initial.map((tab) => ({ ...tab }));
  const api = {
    query: vi.fn(async (queryInfo?: { url?: string | string[] }) => {
      const patterns = queryInfo?.url == null ? [] : Array.isArray(queryInfo.url) ? queryInfo.url : [queryInfo.url];
      if (patterns.length === 0) return tabs.map((tab) => ({ ...tab }));
      return tabs
        .filter((tab) =>
          patterns.some((pattern) => {
            const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
            return pattern.endsWith('*') ? tab.url.startsWith(prefix) : tab.url === pattern;
          }),
        )
        .map((tab) => ({ ...tab }));
    }),
    create: vi.fn(async (props: { url?: string; active?: boolean }) => {
      const tab: FakeTab = { id: nextId++, url: props.url ?? '', active: props.active ?? false, windowId: 1 };
      tabs.push(tab);
      return { ...tab };
    }),
    update: vi.fn(async (tabId: number, props: { url?: string; active?: boolean }) => {
      const tab = tabs.find((item) => item.id === tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      if (props.url != null) tab.url = props.url;
      if (props.active != null) tab.active = props.active;
      return { ...tab };
    }),
    remove: vi.fn(async (tabId: number) => {
      const index = tabs.findIndex((item) => item.id === tabId);
      if (index === -1) throw new Error(`No tab with id: ${tabId}`);
      tabs.splice(index, 1);
    }),
  };
  return { tabs, api };
}

function stubChrome(fakeTabs: ReturnType<typeof createFakeTabs>, sendMessageImpl: (message: unknown) => Promise<unknown>) {
  vi.stubGlobal('chrome', {
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      sendMessage: vi.fn(sendMessageImpl),
      openOptionsPage: vi.fn(async () => undefined),
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
    },
    tabs: {
      ...fakeTabs.api,
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    windows: { update: vi.fn(async () => undefined) },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    storage: {
      local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
  });
}

async function loadBg() {
  vi.resetModules();
  return import('../src/background/index');
}

describe('openOptions deduplication and reachability (#24)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('normal fast SW response opens exactly 1 options tab', async () => {
    const fake = createFakeTabs();
    let bg!: Awaited<ReturnType<typeof loadBg>>;
    stubChrome(fake, async (msg) => {
      const m = msg as { type: string; providerId?: string };
      if (m.type === 'OPEN_OPTIONS') return bg.openOptionsPageReliable(m.providerId);
      return undefined;
    });
    bg = await loadBg();

    const done = openOptionsFromPopup();
    await vi.runAllTimersAsync();
    await done;

    expect(fake.tabs).toHaveLength(1);
    expect(fake.tabs[0].url).toBe('chrome-extension://test/options.html');
    expect(fake.tabs[0].active).toBe(true);
  });

  it('slow SW response (>700ms) after fallback still leaves exactly 1 options tab (no duplicate)', async () => {
    const fake = createFakeTabs();
    // Simulate worst-case interleaving: SW starts query before fallback creates tab, then SW creates after fallback.
    let releaseSw!: () => void;
    const swGate = new Promise<void>((resolve) => {
      releaseSw = resolve;
    });
    const origCreate = fake.api.create.getMockImplementation()!;
    let createCalls = 0;
    fake.api.create.mockImplementation(async (props) => {
      createCalls += 1;
      if (createCalls === 1) {
        // First create is from background, delayed past 700ms fallback
        await swGate;
      }
      return origCreate(props);
    });

    let bg!: Awaited<ReturnType<typeof loadBg>>;
    stubChrome(fake, async (msg) => {
      const m = msg as { type: string; providerId?: string };
      if (m.type === 'OPEN_OPTIONS') return bg.openOptionsPageReliable(m.providerId);
      return undefined;
    });
    bg = await loadBg();

    const done = openOptionsFromPopup();
    await vi.advanceTimersByTimeAsync(750);
    // Fallback has already opened a tab while SW was still stuck inside tabs.create
    expect(fake.tabs).toHaveLength(1);
    releaseSw();
    await vi.runAllTimersAsync();
    await done;

    expect(fake.tabs).toHaveLength(1);
    expect(fake.tabs[0].url).toBe('chrome-extension://test/options.html');
    expect(fake.tabs[0].active).toBe(true);
  });

  it('unresponsive SW still reaches options via fallback with 1 tab', async () => {
    const fake = createFakeTabs();
    stubChrome(fake, () => new Promise(() => { /* never resolves */ }));

    const done = openOptionsFromPopup();
    await vi.advanceTimersByTimeAsync(750);
    await done;

    expect(fake.tabs).toHaveLength(1);
    expect(fake.tabs[0].url).toBe('chrome-extension://test/options.html');
    expect(fake.tabs[0].active).toBe(true);
  });

  it('reuses an existing options tab even when SW is unresponsive', async () => {
    const fake = createFakeTabs([{ id: 42, url: 'chrome-extension://test/options.html', active: false, windowId: 1 }]);
    stubChrome(fake, () => new Promise(() => { /* never resolves */ }));

    const done = openOptionsFromPopup();
    await vi.advanceTimersByTimeAsync(750);
    await done;

    expect(fake.tabs).toHaveLength(1);
    expect(fake.tabs[0].id).toBe(42);
    expect(fake.tabs[0].url).toBe('chrome-extension://test/options.html');
    expect(fake.tabs[0].active).toBe(true);
    expect(fake.api.create).not.toHaveBeenCalled();
  });

  it('preserves provider query parameter with exactly 1 tab across slow SW race', async () => {
    const fake = createFakeTabs([{ id: 7, url: 'chrome-extension://test/options.html', active: false, windowId: 1 }]);
    let bg!: Awaited<ReturnType<typeof loadBg>>;
    stubChrome(fake, async (msg) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      const m = msg as { type: string; providerId?: string };
      if (m.type === 'OPEN_OPTIONS') return bg.openOptionsPageReliable(m.providerId);
      return undefined;
    });
    bg = await loadBg();

    const done = openOptionsFromPopup('acme:main');
    await vi.advanceTimersByTimeAsync(1000);
    await done;

    expect(fake.tabs).toHaveLength(1);
    expect(fake.tabs[0].id).toBe(7);
    expect(fake.tabs[0].url).toBe('chrome-extension://test/options.html?provider=acme%3Amain');
    expect(fake.tabs[0].active).toBe(true);
  });
});
