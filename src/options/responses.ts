import type { ProviderMode } from '../shared/schema';

/** Shape returned by the background for APPLY_STARTER_PROVIDERS (error only on rejection). */
export type StarterApplyResult = { added: string[]; skipped: string[]; replaced: string[]; error?: string };

/** UPSERT_PROVIDER replies `{ saved: true }` only after the provider was written. */
export function providerSaved(response: unknown): boolean {
  return typeof response === 'object' && response !== null && (response as { saved?: unknown }).saved === true;
}

/** True when the background rejected the starter import or replied with an unexpected shape. */
export function starterApplyFailed(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return true;
  const value = result as Partial<StarterApplyResult>;
  if (typeof value.error === 'string' && value.error.length > 0) return true;
  return !Array.isArray(value.added) || !Array.isArray(value.skipped) || !Array.isArray(value.replaced);
}

/**
 * Mode to persist on Save. Done in a teach session sets the stored mode to 'taught' while the
 * options draft may still hold the old value; only a mode the user picked in this edit wins.
 */
export function modeForSave(draftMode: ProviderMode, modeTouched: boolean, storedMode: ProviderMode | undefined): ProviderMode {
  return modeTouched || storedMode == null ? draftMode : storedMode;
}
