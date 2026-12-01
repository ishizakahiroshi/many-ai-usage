import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '../src/shared/schema';

// Synthetic identities only — never a real account address.
const IDENTITY_B = 'person-b@example.com';

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    schema: 'many-ai-usage.provider.v1',
    id: 'fixture:account-a',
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
    ...overrides,
  };
}

describe('content capture with a single registered entry', () => {
  let sendMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = `<p>${IDENTITY_B}</p><p>42% remaining</p>`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function loadContentWith(candidate: ProviderConfig): Promise<void> {
    sendMessage = vi.fn(async (message: { type: string }) => {
      if (message.type === 'GET_PROVIDER_CONTEXT') {
        return { provider: candidate, permissionGranted: true, candidates: [candidate] };
      }
      // The page shows an account that is not the one this entry was taught with.
      if (message.type === 'RESOLVE_ACCOUNT') return { providerId: null };
      return { ok: true };
    });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { sendMessage, onMessage: { addListener: vi.fn() } },
    };
    await import('../src/content/index');
  }

  function sentTypes(): string[] {
    return sendMessage.mock.calls.map(([message]) => (message as { type: string }).type);
  }

  it('checks the account before writing when the only entry has a taught identity', async () => {
    await loadContentWith(provider({
      accountAnchor: { selector: ':root > :nth-child(2) > :nth-child(1)' },
      accountKeyHash: 'a'.repeat(32),
    }));
    await vi.waitFor(() => expect(sentTypes()).toContain('RESOLVE_ACCOUNT'), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(sentTypes()).not.toContain('CAPTURE_RESULT');
  });

  it('still captures a single entry that has no taught identity', async () => {
    await loadContentWith(provider());
    await vi.waitFor(() => expect(sentTypes()).toContain('CAPTURE_RESULT'), { timeout: 3_000 });
    expect(sentTypes()).not.toContain('RESOLVE_ACCOUNT');
  });
});
