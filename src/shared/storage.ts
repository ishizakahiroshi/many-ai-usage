import { accountSaltPattern, createAccountSalt } from './account';
import { diagLog } from './perf';
import {
  makeRuntimeState,
  safeParseProvider,
  safeParseRuntimeState,
  safeParseSnapshot,
  type NormalizedSnapshot,
  type ProviderConfig,
  type ProviderRuntimeState,
} from './schema';

const PROVIDERS_KEY = 'providers';
/** Per-install salt for account identity hashes. Created lazily — only multi-account users need it. */
const ACCOUNT_SALT_KEY = 'accountSalt';
// Legacy (pre schemaVersion 2) combined-object keys, kept only for one-time migration.
const LEGACY_SNAPSHOTS_KEY = 'snapshots';
const LEGACY_RUNTIME_KEY = 'runtimeStates';
const VERSION_KEY = 'schemaVersion';
const STORAGE_SCHEMA_VERSION = 3;

// snapshot:<id> / runtimeState:<id> are separate keys per provider (schemaVersion 2+) so that
// concurrent get-then-set on unrelated providers (e.g. refreshDashboard's parallel refreshes)
// can no longer clobber each other's write to one shared combined object.
function snapshotKey(id: string): string {
  return `snapshot:${id}`;
}

function runtimeStateKey(id: string): string {
  return `runtimeState:${id}`;
}

function localStorage(): chrome.storage.LocalStorageArea {
  return chrome.storage.local;
}

// All provider-list writers run in the background worker after UI callers are routed through
// messages. A single tail prevents overlapping get→set sequences from losing another mutation.
let providerMutationTail: Promise<void> = Promise.resolve();

function runProviderMutation<T>(mutation: () => Promise<T>): Promise<T> {
  const run = providerMutationTail.then(mutation, mutation);
  providerMutationTail = run.then(() => undefined, () => undefined);
  return run;
}

/** One-time migration from the pre-v2 combined `snapshots`/`runtimeStates` objects to per-provider keys. */
async function migrateToPerProviderKeys(): Promise<void> {
  const result = await localStorage().get([LEGACY_SNAPSHOTS_KEY, LEGACY_RUNTIME_KEY]);
  const legacySnapshots = (result[LEGACY_SNAPSHOTS_KEY] ?? {}) as Record<string, unknown>;
  const legacyRuntimeStates = (result[LEGACY_RUNTIME_KEY] ?? {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [id, snapshot] of Object.entries(legacySnapshots)) patch[snapshotKey(id)] = snapshot;
  for (const [id, state] of Object.entries(legacyRuntimeStates)) patch[runtimeStateKey(id)] = state;
  if (Object.keys(patch).length > 0) await localStorage().set(patch);
  await localStorage().remove([LEGACY_SNAPSHOTS_KEY, LEGACY_RUNTIME_KEY]);
}

function stripLegacyAccountAnchors(rawProviders: unknown[]): { providers: unknown[]; affectedIds: string[] } {
  const affectedIds: string[] = [];
  const providers = rawProviders.map((rawProvider) => {
    if (!rawProvider || typeof rawProvider !== 'object' || Array.isArray(rawProvider)) return rawProvider;
    const record = rawProvider as Record<string, unknown>;
    if (!Object.hasOwn(record, 'accountAnchor') && !Object.hasOwn(record, 'accountKeyHash')) return rawProvider;
    const next = { ...record };
    delete next.accountAnchor;
    delete next.accountKeyHash;
    if (typeof record.id === 'string') affectedIds.push(record.id);
    return next;
  });
  return { providers, affectedIds };
}

export async function initializeStorage(): Promise<void> {
  const result = await localStorage().get([PROVIDERS_KEY, VERSION_KEY]);
  const rawProviders = result[PROVIDERS_KEY];
  const patch: Record<string, unknown> = {};
  if (!Array.isArray(rawProviders)) patch[PROVIDERS_KEY] = [];
  const storedVersion = typeof result[VERSION_KEY] === 'number' ? result[VERSION_KEY] : 0;
  if (storedVersion < STORAGE_SCHEMA_VERSION) {
    if (storedVersion < 2) await migrateToPerProviderKeys();
    if (storedVersion < 3 && Array.isArray(rawProviders)) {
      // v1/v2 account anchors reused the metric fingerprint shape. Its selector/id/class/
      // aria-label and nearbyLabel could contain the raw identity, so no field-by-field salvage
      // is safe. Clear anchor+hash together and require one explicit account re-teach.
      const migrated = stripLegacyAccountAnchors(rawProviders);
      if (migrated.affectedIds.length > 0) {
        patch[PROVIDERS_KEY] = migrated.providers;
        const keys = migrated.affectedIds.map(runtimeStateKey);
        const states = await localStorage().get(keys);
        for (const id of migrated.affectedIds) {
          const existing = safeParseRuntimeState(states[runtimeStateKey(id)]) ?? makeRuntimeState(id);
          patch[runtimeStateKey(id)] = {
            ...existing,
            status: 'needs_teaching',
            pageBinding: 'stale',
            errorLabel: 'Re-teach the account identity to continue multi-account matching.',
          } satisfies ProviderRuntimeState;
        }
      }
    }
    patch[VERSION_KEY] = STORAGE_SCHEMA_VERSION;
  }
  if (Object.keys(patch).length > 0) await localStorage().set(patch);
}

/**
 * Salt used to hash account identities. Generated on first use and never rotated —
 * rotating it would orphan every stored accountKeyHash. Only the background worker reads
 * it, so a content script never sees the salt.
 */
let accountSaltInFlight: Promise<string> | null = null;

export function getAccountSalt(): Promise<string> {
  if (accountSaltInFlight) return accountSaltInFlight;
  const pending = (async () => {
    const result = await localStorage().get(ACCOUNT_SALT_KEY);
    const existing = result[ACCOUNT_SALT_KEY];
    if (typeof existing === 'string' && accountSaltPattern.test(existing)) return existing;
    const salt = createAccountSalt();
    await localStorage().set({ [ACCOUNT_SALT_KEY]: salt });
    return salt;
  })();
  accountSaltInFlight = pending;
  void pending.finally(() => {
    if (accountSaltInFlight === pending) accountSaltInFlight = null;
  }).catch(() => {
    // The caller receives the original rejection; this only handles the cleanup chain.
  });
  return pending;
}

export type ApplyProvidersResult = { added: string[]; skipped: string[]; replaced: string[] };

/**
 * Merge remote/sample providers into local storage.
 * Default: add unknown ids only (never overwrite user teach / Re-teach).
 * With replaceExisting: overwrite matching ids' url/metrics/mode (opt-in only).
 */
async function applyStarterProvidersUnlocked(
  remote: ProviderConfig[],
  options: { replaceExisting?: boolean } = {},
): Promise<ApplyProvidersResult> {
  const replaceExisting = options.replaceExisting === true;
  const existingProviders = await getProviders();
  const existingById = new Map(existingProviders.map((provider) => [provider.id, provider]));
  const added: string[] = [];
  const skipped: string[] = [];
  const replaced: string[] = [];
  const now = new Date().toISOString();
  let nextProviders = [...existingProviders];
  let baseOrder = existingProviders.length;
  // A pack that repeats an id must not store two providers under that id (or replace twice):
  // the first entry wins and later repeats are reported as skipped.
  const appliedIds = new Set<string>();
  const movedIds: string[] = [];
  const untaughtIds: string[] = [];

  for (const remoteProvider of remote) {
    if (appliedIds.has(remoteProvider.id)) {
      skipped.push(remoteProvider.id);
      continue;
    }
    const existing = existingById.get(remoteProvider.id);
    if (!existing) {
      // Same write gate as upsertProvider: an entry that fails the schema would be dropped on
      // the next read and then erased by the next write.
      const candidate = safeParseProvider({ ...remoteProvider, order: baseOrder });
      if (!candidate) {
        skipped.push(remoteProvider.id);
        continue;
      }
      nextProviders.push(candidate);
      baseOrder += 1;
      added.push(candidate.id);
      appliedIds.add(candidate.id);
      continue;
    }
    if (!replaceExisting) {
      skipped.push(remoteProvider.id);
      continue;
    }
    const current = nextProviders.find((provider) => provider.id === remoteProvider.id) ?? existing;
    const merged = safeParseProvider({
      ...current,
      displayName: remoteProvider.displayName,
      url: remoteProvider.url,
      urlMatch: remoteProvider.urlMatch,
      mode: remoteProvider.mode,
      refreshIntervalMinutes: remoteProvider.refreshIntervalMinutes,
      metrics: remoteProvider.metrics,
      // Sample / starter icons hydrate into iconDataUrl; opt-in replace updates them too.
      ...(remoteProvider.iconDataUrl ? { iconDataUrl: remoteProvider.iconDataUrl } : {}),
      updatedAt: now,
    });
    if (!merged) {
      skipped.push(remoteProvider.id);
      continue;
    }
    nextProviders = nextProviders.map((provider) => (provider.id === merged.id ? merged : provider));
    replaced.push(remoteProvider.id);
    if (existing.url !== merged.url) movedIds.push(merged.id);
    else if (existing.mode === 'taught' && merged.mode !== 'taught') untaughtIds.push(merged.id);
    appliedIds.add(remoteProvider.id);
  }

  if (added.length === 0 && replaced.length === 0) {
    return { added: [], skipped, replaced: [] };
  }

  await localStorage().set({ [PROVIDERS_KEY]: nextProviders });
  // The stored values were read from the previous page, and access may be missing for the new one.
  if (movedIds.length > 0) await localStorage().remove(movedIds.flatMap((id) => [snapshotKey(id), runtimeStateKey(id)]));
  // Same page, but its taught values are no longer read: drop them and their problems, keep the access state.
  for (const id of untaughtIds) {
    await clearSnapshot(id);
    if ((await getRuntimeState(id)).status !== 'needs_permission') await setRuntimeState(makeRuntimeState(id));
  }
  // Per-provider keys: only touch the ids this call actually affects, never a shared object.
  const touchedIds = [...added, ...replaced];
  const existingResult = await localStorage().get(touchedIds.map(runtimeStateKey));
  await Promise.all(touchedIds.map(async (id) => {
    if (existingResult[runtimeStateKey(id)] === undefined) {
      await localStorage().set({ [runtimeStateKey(id)]: makeRuntimeState(id, 'needs_permission') });
    }
  }));
  return { added, skipped, replaced };
}

export function applyStarterProviders(
  remote: ProviderConfig[],
  options: { replaceExisting?: boolean } = {},
): Promise<ApplyProvidersResult> {
  return runProviderMutation(() => applyStarterProvidersUnlocked(remote, options));
}

export async function getProviders(): Promise<ProviderConfig[]> {
  const result = await localStorage().get(PROVIDERS_KEY);
  const raw = Array.isArray(result[PROVIDERS_KEY]) ? result[PROVIDERS_KEY] : [];
  const providers = raw
    .map(safeParseProvider)
    .filter((provider): provider is ProviderConfig => provider !== null);
  // A dropped entry disappears permanently on the next write, so say so at least once. Only the
  // count and the id-shaped field are logged — never the stored values themselves.
  if (providers.length < raw.length) {
    diagLog('storage.providers.dropped', {
      dropped: raw.length - providers.length,
      kept: providers.length,
      droppedIds: raw
        .filter((entry) => safeParseProvider(entry) === null)
        .map((entry) => (typeof (entry as { id?: unknown })?.id === 'string' ? (entry as { id: string }).id : null)),
    });
  }
  return providers.sort((a, b) => a.order - b.order);
}

export async function getProvider(id: string): Promise<ProviderConfig | null> {
  return (await getProviders()).find((provider) => provider.id === id) ?? null;
}

/**
 * Write one provider. Every provider-list read drops entries that fail the schema, and the next
 * write would then erase them for good, so nothing that fails the schema is ever written.
 * Resolves false (and writes nothing) when the provider would not validate.
 */
export function upsertProvider(provider: ProviderConfig): Promise<boolean> {
  return runProviderMutation(async () => {
    const providers = await getProviders();
    const exists = providers.some((item) => item.id === provider.id);
    const valid = safeParseProvider(exists ? provider : { ...provider, order: provider.order ?? providers.length });
    if (!valid) {
      diagLog('storage.providers.rejected', { id: typeof provider?.id === 'string' ? provider.id : null });
      return false;
    }
    const next = exists
      ? providers.map((item) => (item.id === valid.id ? valid : item))
      : [...providers, valid];
    await localStorage().set({ [PROVIDERS_KEY]: next });
    return true;
  });
}

export function deleteProvider(id: string): Promise<void> {
  return runProviderMutation(async () => {
    const providers = (await getProviders()).filter((provider) => provider.id !== id);
    await localStorage().set({ [PROVIDERS_KEY]: providers });
    await localStorage().remove([snapshotKey(id), runtimeStateKey(id)]);
  });
}

export async function getSnapshot(id: string): Promise<NormalizedSnapshot | null> {
  const result = await localStorage().get(snapshotKey(id));
  return safeParseSnapshot(result[snapshotKey(id)]);
}

export async function setSnapshot(snapshot: NormalizedSnapshot): Promise<void> {
  await localStorage().set({ [snapshotKey(snapshot.providerId)]: snapshot });
}

export async function clearSnapshot(id: string): Promise<void> {
  await localStorage().remove(snapshotKey(id));
}

export async function getRuntimeState(id: string): Promise<ProviderRuntimeState> {
  const result = await localStorage().get(runtimeStateKey(id));
  return safeParseRuntimeState(result[runtimeStateKey(id)]) ?? makeRuntimeState(id);
}

export async function setRuntimeState(state: ProviderRuntimeState): Promise<void> {
  await localStorage().set({ [runtimeStateKey(state.providerId)]: state });
}

export function reorderProviders(ids: string[]): Promise<void> {
  return runProviderMutation(async () => {
    const providers = await getProviders();
    const positions = new Map(ids.map((id, index) => [id, index]));
    const next = providers.map((provider, index) => ({ ...provider, order: positions.get(provider.id) ?? ids.length + index }));
    await localStorage().set({ [PROVIDERS_KEY]: next });
  });
}

export async function getDashboard() {
  const providers = await getProviders();
  const snapshots = await Promise.all(providers.map(async (provider) => [provider.id, await getSnapshot(provider.id)] as const));
  const runtimeStates = await Promise.all(providers.map(async (provider) => [provider.id, await getRuntimeState(provider.id)] as const));
  return {
    providers,
    snapshots: Object.fromEntries(snapshots),
    runtimeStates: Object.fromEntries(runtimeStates),
  };
}
