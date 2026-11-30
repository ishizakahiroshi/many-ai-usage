import { useEffect, useMemo, useState } from 'preact/hooks';
import type { DashboardResponse } from '../shared/messages';
import { ageLabel, formatMetric, remainingPercent, resetLabel, statusLabel } from '../shared/format';
import type { NormalizedMetric, ProviderConfig, ProviderRuntimeState } from '../shared/schema';
import {
  initI18n,
  listLocales,
  setStoredUiLocale,
  UI_LOCALE_STORAGE_KEY,
  type LocaleCatalog,
  type TranslateFn,
} from '../shared/i18n';
import { USAGE_GUIDE_URL } from '../shared/samples';
import { obsLog } from '../shared/perf';
import { sendMessage } from '../shared/runtime';
import { originPattern } from '../shared/url';
import './styles.css';

function teachFailMessage(t: TranslateFn, reason?: string): string {
  if (reason === 'permission_denied') return t('popup.teachFailPerm');
  if (reason === 'provider_missing') return t('popup.teachFailMissing');
  if (reason === 'content_script_unreachable') return t('popup.teachFailUnreachable');
  if (reason === 'tab_create_failed') return t('popup.teachFailTab');
  return t('popup.teachFailGeneric');
}

function level(metric: NormalizedMetric): string {
  const value = remainingPercent(metric);
  if (value == null) return 'neutral';
  if (value < 30) return 'bad';
  if (value < 70) return 'warn';
  return 'ok';
}

interface ProviderGroup {
  key: string;
  label: string;
  iconDataUrl?: string;
  providers: ProviderConfig[];
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Group entries that stand for one service. Same display name + same origin means the same
 * service registered with several accounts, which is drawn as one heading with a row per
 * account. A single-entry group renders exactly as before.
 */
function groupProviders(providers: ProviderConfig[]): ProviderGroup[] {
  const groups: ProviderGroup[] = [];
  for (const provider of providers) {
    const key = `${provider.displayName}::${originOf(provider.url)}`;
    const existing = groups.find((group) => group.key === key);
    if (existing) existing.providers.push(provider);
    else groups.push({ key, label: provider.displayName, iconDataUrl: provider.iconDataUrl, providers: [provider] });
  }
  return groups;
}

function lowestMetric(metrics: NormalizedMetric[]): string | null {
  const candidates = metrics
    .map((metric) => ({ id: metric.id, value: remainingPercent(metric) }))
    .filter((item): item is { id: string; value: number } => item.value != null);
  return candidates.sort((a, b) => a.value - b.value)[0]?.id ?? null;
}

function openOptions(providerId?: string) {
  const qs = providerId ? `?provider=${encodeURIComponent(providerId)}` : '';
  const url = chrome.runtime.getURL(`options.html${qs}`);
  // Background re-navigates zombie options tabs after extension reload.
  // If the SW does not answer (sleep/hang), open from the popup as a fallback.
  obsLog('popup.openOptions.click', { hasProvider: Boolean(providerId) });
  let settled = false;
  const fallback = window.setTimeout(() => {
    if (settled) return;
    settled = true;
    obsLog('popup.openOptions.path', { path: 'fallback-timeout-700ms' });
    void chrome.tabs.create({ url, active: true });
  }, 700);
  void sendMessage<{ opened?: boolean; tabId?: number }>({ type: 'OPEN_OPTIONS', providerId })
    .then((result) => {
      if (settled) {
        obsLog('popup.openOptions.path', { path: 'bg-late-after-fallback', opened: result?.opened ?? false, tabId: result?.tabId });
        return;
      }
      settled = true;
      window.clearTimeout(fallback);
      if (!result?.opened) {
        obsLog('popup.openOptions.path', { path: 'popup-create-after-bg-false' });
        void chrome.tabs.create({ url, active: true });
        return;
      }
      obsLog('popup.openOptions.path', { path: 'bg', opened: true, tabId: result.tabId });
    })
    .catch((error: unknown) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(fallback);
      obsLog('popup.openOptions.path', {
        path: 'popup-create-after-bg-error',
        error: error instanceof Error ? error.name : 'unknown',
      });
      void chrome.tabs.create({ url, active: true });
    });
}

function openSampleOptions() {
  void chrome.tabs.create({ url: chrome.runtime.getURL('options.html?importStarter=1'), active: true });
}

function openUsageGuide() {
  void chrome.tabs.create({ url: USAGE_GUIDE_URL, active: true });
}

function refresh(providerId: string, reload: () => void) {
  void sendMessage({ type: 'REFRESH_PROVIDER', providerId }).then(() => window.setTimeout(reload, 350));
}

async function allowAccess(provider: ProviderConfig, reload: () => void): Promise<void> {
  let granted = false;
  try { granted = await chrome.permissions.request({ origins: [originPattern(provider.url)] }); } catch { granted = false; }
  await sendMessage({ type: 'SYNC_PERMISSION', providerId: provider.id, granted });
  reload();
}

function MiniMetric({ metric, lowest, t }: { metric: NormalizedMetric; lowest: boolean; t: TranslateFn }) {
  const value = remainingPercent(metric);
  return (
    <div class={`mini-metric ${lowest ? 'lowest' : ''}`} title={metric.evidence.value}>
      <div class="mini-topline">
        {lowest && <span class="lowest-mark" aria-label="lowest remaining">▶</span>}
        <span class="window-label">{metric.window.label}</span>
        <strong>{formatMetric(metric)}</strong>
      </div>
      <div class="mini-bar" aria-hidden="true"><span class={`bar-fill ${level(metric)}`} style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }} /></div>
      <div class="reset-label">{resetLabel(metric, t)}</div>
    </div>
  );
}

function ProviderRow({ provider, rowLabel, snapshot, state, reload, t, dragging, onDragStart, onDragEnd, onDropOn }: {
  provider: ProviderConfig;
  /** Service name normally; the account name when several accounts share this service. */
  rowLabel: string;
  snapshot: DashboardResponse['snapshots'][string];
  state: ProviderRuntimeState;
  reload: () => void;
  t: TranslateFn;
  dragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDropOn: (fromId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const lowest = useMemo(() => lowestMetric(snapshot?.metrics ?? []), [snapshot]);
  const metrics = snapshot?.metrics ?? [];
  return (
    <article
      class={`provider-row ${expanded ? 'expanded' : ''} ${dragging ? 'dragging' : ''}`}
      onDragOver={(event) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      }}
      onDrop={(event) => {
        event.preventDefault();
        const fromId = event.dataTransfer?.getData('text/plain');
        if (fromId) onDropOn(fromId);
      }}
    >
      <div class="row-main">
        <span
          class="drag-handle"
          draggable
          title={t('popup.reorder')}
          aria-label={t('popup.reorderAria', { name: provider.displayName })}
          onDragStart={(event) => {
            event.dataTransfer?.setData('text/plain', provider.id);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
            onDragStart();
          }}
          onDragEnd={onDragEnd}
        >☰</span>
        <div class="provider-name" title={provider.url}>
          {provider.iconDataUrl
            ? <img class="provider-icon" src={provider.iconDataUrl} alt="" aria-hidden="true" />
            : null}
          <div class="provider-name-copy">
            <span class="provider-name-text">{rowLabel}</span>
            <small class="provider-age">{t('popup.lastUpdated', { value: ageLabel(snapshot?.capturedAt ?? null, t) })}</small>
          </div>
        </div>
        <div class="windows" style={{ gridTemplateColumns: `repeat(${Math.max(1, Math.min(3, metrics.length))}, minmax(0, 1fr))` }}>
          {metrics.length > 0
            ? metrics.map((metric) => <MiniMetric key={metric.id} metric={metric} lowest={metric.id === lowest} t={t} />)
            : <span class="empty-value">{t('popup.noUsageCaptured')}</span>}
        </div>
        <button class="icon-button" onClick={() => refresh(provider.id, reload)} title={t('popup.refresh')} aria-label={t('popup.refreshAria', { name: provider.displayName })}>↻</button>
        <button class="icon-button" onClick={() => setExpanded((value) => !value)} title={t('popup.details')} aria-expanded={expanded} aria-label={t('popup.detailsAria', { name: provider.displayName })}>{expanded ? '▴' : '▾'}</button>
      </div>
      {expanded && (
        <div class="row-details">
          <span>{t('popup.confidence', { value: state.confidence })}</span>
          <span>{t('popup.source', { value: snapshot?.source ?? '—' })}</span>
          <span>{t('popup.captured', { value: ageLabel(snapshot?.capturedAt ?? null, t) })}</span>
          <div class="row-actions">
            <button onClick={() => void sendMessage({ type: 'OPEN_PROVIDER', providerId: provider.id })}>{t('popup.openPage')}</button>
            <button onClick={() => openOptions(provider.id)}>{t('popup.settings')}</button>
          </div>
        </div>
      )}
    </article>
  );
}

function IssueCard({ provider, snapshot, state, reload, t }: {
  provider: ProviderConfig;
  snapshot: DashboardResponse['snapshots'][string];
  state: ProviderRuntimeState;
  reload: () => void;
  t: TranslateFn;
}) {
  const [teachError, setTeachError] = useState('');
  const [teachBusy, setTeachBusy] = useState(false);
  const tile = snapshot?.source === 'page_only';
  const needsTeaching = state.status === 'needs_teaching';
  // Snapshot may say "Re-teach needed for: …" while runtime status is still warning — the status
  // only flips after NEEDS_TEACHING_FAILURE_THRESHOLD consecutive failures (shared/schema.ts).
  const reteachMessage = snapshot?.warningReason ?? snapshot?.lastFailureReason ?? state.errorLabel ?? '';
  const reteachMentioned = /re-teach|reteach|教え直/i.test(reteachMessage);
  const taughtMetrics = provider.metrics.filter((metric) => metric.enabled && metric.valueAnchor);
  // Must offer a teach entry whenever the UI tells the user to re-teach — Warning alone used to hide the button.
  const showReteach = state.status !== 'needs_permission' && (
    needsTeaching
    || reteachMentioned
    || (taughtMetrics.length > 0 && (state.status === 'warning' || state.status === 'error'))
  );
  const showTrack = state.status !== 'needs_permission' && taughtMetrics.length === 0 && !tile;
  const title = state.status === 'needs_permission'
    ? t('popup.permissionNeeded')
    : needsTeaching || reteachMentioned
      ? t('popup.reteachNeeded')
      : tile
        ? t('popup.pageTile')
        : state.status === 'never_seen'
          ? t('popup.readyToCapture')
          : statusLabel(state, t);
  const body = state.status === 'needs_permission'
    ? t('popup.permissionBody')
    : needsTeaching
      ? t('popup.reteachBody')
      : reteachMessage
        ? reteachMessage
        : tile
          ? t('popup.tileBody')
          : state.errorLabel ?? t('popup.openOnce');
  const ensurePermission = async (): Promise<boolean> => {
    try {
      const origin = originPattern(provider.url);
      const allowed = await chrome.permissions.contains({ origins: [origin] });
      if (allowed) return true;
      const granted = await chrome.permissions.request({ origins: [origin] });
      await sendMessage({ type: 'SYNC_PERMISSION', providerId: provider.id, granted });
      if (!granted) {
        setTeachError(teachFailMessage(t, 'permission_denied'));
        return false;
      }
      return true;
    } catch {
      return true;
    }
  };

  const startTeach = (metricId?: string, options?: { resetFirst?: boolean }) => {
    setTeachError('');
    setTeachBusy(true);
    void (async () => {
      try {
        if (!(await ensurePermission())) return;
        if (options?.resetFirst) {
          await sendMessage({ type: 'RESET_TEACH', providerId: provider.id });
        }
        const result = await sendMessage<{ started?: boolean; reason?: string }>({
          type: 'START_PICKER',
          providerId: provider.id,
          // After reset, always start a fresh multi-metric teach (no broken metric id).
          metricId: options?.resetFirst ? undefined : metricId,
        });
        if (!result?.started) {
          setTeachError(teachFailMessage(t, result?.reason));
          obsLog('popup.teach.failed', { providerId: provider.id, reason: result?.reason ?? 'unknown' });
        } else {
          window.close();
        }
      } catch (error) {
        setTeachError(teachFailMessage(t));
        obsLog('popup.teach.exception', { error: error instanceof Error ? error.name : 'unknown' });
      } finally {
        setTeachBusy(false);
        reload();
      }
    })();
  };
  return (
    <article class="issue-card">
      <div class="issue-heading">
        {provider.iconDataUrl ? <img class="provider-icon" src={provider.iconDataUrl} alt="" aria-hidden="true" /> : null}
        <strong>{provider.displayName}</strong>
        <span class="status-badge">{title}</span>
      </div>
      <p>{body}</p>
      {teachError ? <p class="teach-error">{teachError}</p> : null}
      <div class="issue-actions">
        {state.status === 'needs_permission' && <button onClick={() => void allowAccess(provider, reload)}>{t('popup.allowAccess')}</button>}
        {showReteach && (
          <button
            class="primary-action"
            disabled={teachBusy}
            onClick={() => startTeach(undefined, { resetFirst: true })}
            title={t('popup.fixTrackingTitle')}
          >
            {t('popup.fixTracking')}
          </button>
        )}
        {showReteach && taughtMetrics.length > 0
          ? taughtMetrics.map((metric) => (
            <button key={metric.metricId} disabled={teachBusy} onClick={() => startTeach(metric.metricId)}>
              {taughtMetrics.length === 1 ? t('popup.reteach') : t('popup.reteachNamed', { label: metric.label })}
            </button>
          ))
          : null}
        {showTrack && <button class="primary-action" disabled={teachBusy} onClick={() => startTeach()}>{t('popup.track')}</button>}
        <button onClick={() => void sendMessage({ type: 'OPEN_PROVIDER', providerId: provider.id })}>{t('popup.open')}</button>
        <button onClick={() => refresh(provider.id, reload)}>{tile ? t('popup.reparse') : t('popup.capture')}</button>
        {/* No delete here: it drops taught values and account marks with no undo, so it lives only in options behind a confirm. */}
        {state.status === 'needs_permission' && <button onClick={() => openOptions(provider.id)}>{t('popup.settings')}</button>}
      </div>
    </article>
  );
}

function PopupApp() {
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [opening, setOpening] = useState(true);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [t, setT] = useState<TranslateFn | null>(null);
  const [locale, setLocale] = useState('en');
  const [catalog, setCatalog] = useState<LocaleCatalog | null>(null);
  const extensionVersion = chrome.runtime.getManifest().version;
  const reload = () => void sendMessage<DashboardResponse>({ type: 'GET_DASHBOARD' }).then(setDashboard);

  const applyI18n = () => {
    void initI18n()
      .then((i18n) => {
        setT(() => i18n.t);
        setLocale(i18n.locale);
        setCatalog(i18n.catalog);
      })
      .catch(() => setT(() => (key: string) => key));
  };

  useEffect(() => {
    void (async () => {
      // Opening the popup must stay lightweight: users may only want to change a setting, and a
      // full refresh can need to open or wait for several usage pages.  Show the local snapshot
      // first; explicit refresh buttons remain available for a fresh capture.
      const next = await sendMessage<DashboardResponse>({ type: 'GET_DASHBOARD' });
      setDashboard(next);
      setOpening(false);
    })();
  }, []);
  useEffect(() => {
    applyI18n();
  }, []);
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      if (changes[UI_LOCALE_STORAGE_KEY]) {
        applyI18n();
        return;
      }
      if (debounceTimer != null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        reload();
      }, 120);
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    return () => {
      if (debounceTimer != null) clearTimeout(debounceTimer);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
  }, []);

  const changeLocale = (code: string) => {
    void setStoredUiLocale(code).then(() => applyI18n());
  };

  const refreshAll = () => {
    setRefreshingAll(true);
    void (async () => {
      try {
        await sendMessage({ type: 'REFRESH_DASHBOARD' });
        const next = await sendMessage<DashboardResponse>({ type: 'GET_DASHBOARD' });
        setDashboard(next);
      } catch {
        // Keep the last local snapshot visible if a background refresh cannot start.
      } finally {
        setRefreshingAll(false);
      }
    })();
  };

  const reorder = async (fromId: string, toId: string) => {
    if (fromId === toId || !dashboard) return;
    // Full provider list (same contract as options) so issue rows keep relative order.
    const ids = dashboard.providers.map((provider) => provider.id);
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(toId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, fromId);
    await sendMessage({ type: 'REORDER_PROVIDERS', ids });
    setDraggedId(null);
    reload();
  };

  if (opening || !dashboard || !t) return <div class="popup-shell loading">{t?.('popup.loading') ?? t?.('common.loading') ?? 'Loading…'}</div>;
  const normal = dashboard.providers.filter((provider) => {
    const state = dashboard.runtimeStates[provider.id];
    const snapshot = dashboard.snapshots[provider.id];
    return state?.status === 'ok' || state?.status === 'warning' || state?.status === 'stale' ? Boolean(snapshot?.metrics.length) : false;
  });
  const issues = dashboard.providers.filter((provider) => !normal.some((item) => item.id === provider.id));
  const localeOptions = catalog ? listLocales(catalog) : [{ code: locale, label: locale }];
  return (
    <div class="popup-shell">
      <header class="popup-header">
        <div class="brand">
          <img class="app-icon" src={chrome.runtime.getURL('assets/icons/icon-192.png')} width={22} height={22} alt="" />
          <strong>many-ai-usage</strong>
          <span>v{extensionVersion}</span>
        </div>
        <div class="header-actions">
          <button
            class="header-action-button refresh-all-button"
            type="button"
            disabled={refreshingAll}
            onClick={refreshAll}
            title={t('popup.refreshAll')}
          >{refreshingAll ? t('popup.refreshingAll') : t('popup.refreshAll')}</button>
          <label class="locale-select-wrap">
            <span class="visually-hidden">{t('common.language')}</span>
            <select
              class="locale-select"
              value={locale}
              aria-label={t('common.language')}
              onChange={(event) => changeLocale(event.currentTarget.value)}
            >
              {localeOptions.map((item) => (
                <option key={item.code} value={item.code}>{item.label}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            class="header-action-button"
            onClick={() => {
              void chrome.tabs.create({ url: chrome.runtime.getURL('options.html?report=1'), active: true });
            }}
          >{t('report.link')}</button>
          <button type="button" class="header-action-button" onClick={() => openOptions()}>⚙ {t('common.options')}</button>
        </div>
      </header>
      <section class="provider-list" aria-label="Usage providers">
        {normal.length === 0 && (
          <div class="empty-state">
            <strong>{dashboard.providers.length === 0 ? t('popup.noProviders') : t('popup.nothingCaptured')}</strong>
            <span>{dashboard.providers.length === 0 ? t('popup.emptyNoProviders') : t('popup.emptyOpenPage')}</span>
            {dashboard.providers.length === 0 && (
              <div class="empty-actions">
                <button class="sample-button" onClick={openSampleOptions}>{t('samples.trySamples')}</button>
                <button onClick={openUsageGuide}>{t('usageGuide.link')}</button>
              </div>
            )}
          </div>
        )}
        {groupProviders(normal).map((group) => {
          const multi = group.providers.length > 1;
          const rows = group.providers.map((provider, index) => (
            <ProviderRow
              key={provider.id}
              provider={provider}
              rowLabel={multi
                ? (provider.accountLabel?.trim() || t('popup.unnamedAccount', { n: index + 1 }))
                : provider.displayName}
              snapshot={dashboard.snapshots[provider.id]}
              state={dashboard.runtimeStates[provider.id]}
              reload={reload}
              t={t}
              dragging={draggedId === provider.id}
              onDragStart={() => setDraggedId(provider.id)}
              onDragEnd={() => setDraggedId(null)}
              onDropOn={(fromId) => {
                void reorder(fromId, provider.id);
              }}
            />
          ));
          if (!multi) return rows;
          return (
            <section class="provider-group" key={group.key}>
              <header class="provider-group-heading">
                {group.iconDataUrl
                  ? <img class="provider-icon" src={group.iconDataUrl} alt="" aria-hidden="true" />
                  : null}
                <strong>{group.label}</strong>
                <span class="provider-group-count">{t('popup.accountCount', { n: group.providers.length })}</span>
              </header>
              {rows}
            </section>
          );
        })}
      </section>
      {issues.length > 0 && (
        <section class="issues">
          <button class="issues-toggle" onClick={() => setIssuesOpen((value) => !value)} aria-expanded={issuesOpen}>
            {t('popup.needsAttention', { count: issues.length })}
          </button>
          {issuesOpen && (
            <div class="issue-list">
              {issues.map((provider) => (
                <IssueCard
                  key={provider.id}
                  provider={provider}
                  snapshot={dashboard.snapshots[provider.id]}
                  state={dashboard.runtimeStates[provider.id]}
                  reload={reload}
                  t={t}
                />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

import { render } from 'preact';
render(<PopupApp />, document.getElementById('app')!);
