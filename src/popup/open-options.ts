import { obsLog } from '../shared/perf';
import { sendMessage } from '../shared/runtime';

function optionsBaseUrl(): string {
  return chrome.runtime.getURL('options.html');
}

function isOptionsTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  const base = optionsBaseUrl();
  return url === base || url.startsWith(`${base}?`) || url.startsWith(`${base}#`);
}

async function queryOptionsTabs(): Promise<chrome.tabs.Tab[]> {
  if (typeof chrome.tabs.query !== 'function') return [];
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => {
      const candidate = tab.url ?? (tab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
      return isOptionsTabUrl(candidate);
    })
    .sort((a, b) => (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER));
}

async function dedupeOptionsTabs(url: string): Promise<number | undefined> {
  const tabs = await queryOptionsTabs();
  const keeper = tabs[0];
  if (keeper?.id == null) return undefined;
  if (tabs.length > 1) {
    try {
      await chrome.tabs.update(keeper.id, { url, active: true });
      if (keeper.windowId != null && chrome.windows?.update) {
        await chrome.windows.update(keeper.windowId, { focused: true });
      }
    } catch { /* best-effort focus on keeper */ }
    for (const dup of tabs.slice(1)) {
      if (dup.id == null) continue;
      try {
        await chrome.tabs.remove(dup.id);
      } catch { /* already closed by background or user */ }
    }
  }
  return keeper.id;
}

async function openOptionsLocally(url: string): Promise<number | undefined> {
  const existing = await queryOptionsTabs();
  const keeper = existing[0];
  if (keeper?.id != null) {
    try {
      await chrome.tabs.update(keeper.id, { url, active: true });
      if (keeper.windowId != null && chrome.windows?.update) {
        await chrome.windows.update(keeper.windowId, { focused: true });
      }
      for (const dup of existing.slice(1)) {
        if (dup.id == null) continue;
        try {
          await chrome.tabs.remove(dup.id);
        } catch { /* already closed */ }
      }
      return keeper.id;
    } catch {
      /* fall through to create */
    }
  }
  const created = await chrome.tabs.create({ url, active: true });
  return (await dedupeOptionsTabs(url)) ?? created?.id;
}

export function openOptionsFromPopup(providerId?: string): Promise<void> {
  const qs = providerId ? `?provider=${encodeURIComponent(providerId)}` : '';
  const url = chrome.runtime.getURL(`options.html${qs}`);
  // Background re-navigates zombie options tabs after extension reload.
  // If the SW does not answer (sleep/hang), open or reuse from the popup as a fallback,
  // and deduplicate if the SW answers late so a single click never leaves two options tabs.
  obsLog('popup.openOptions.click', { hasProvider: Boolean(providerId) });
  return new Promise<void>((resolve) => {
    let settled = false;
    let fallbackTask: Promise<number | undefined> | null = null;
    const fallback = setTimeout(() => {
      if (settled) return;
      settled = true;
      obsLog('popup.openOptions.path', { path: 'fallback-timeout-700ms' });
      fallbackTask = openOptionsLocally(url);
      void fallbackTask.finally(resolve);
    }, 700);
    void sendMessage<{ opened?: boolean; tabId?: number }>({ type: 'OPEN_OPTIONS', providerId })
      .then(async (result) => {
        if (settled) {
          obsLog('popup.openOptions.path', { path: 'bg-late-after-fallback', opened: result?.opened ?? false, tabId: result?.tabId });
          if (fallbackTask) {
            try { await fallbackTask; } catch { /* ignore */ }
          }
          if (result?.opened) {
            await dedupeOptionsTabs(url);
          }
          return;
        }
        settled = true;
        clearTimeout(fallback);
        if (!result?.opened) {
          obsLog('popup.openOptions.path', { path: 'popup-create-after-bg-false' });
          void openOptionsLocally(url).finally(resolve);
          return;
        }
        obsLog('popup.openOptions.path', { path: 'bg', opened: true, tabId: result.tabId });
        resolve();
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallback);
        obsLog('popup.openOptions.path', {
          path: 'popup-create-after-bg-error',
          error: error instanceof Error ? error.name : 'unknown',
        });
        void openOptionsLocally(url).finally(resolve);
      });
  });
}
