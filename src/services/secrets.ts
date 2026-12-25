import { ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from '../stores/settings';

/**
 * The keys Aether holds. They live in Windows Credential Manager and are used by the Rust side
 * (`src-tauri/src/secrets.rs`). This window can set or delete one and ask whether there is one;
 * it can never read one back.
 */
export const SECRET_IDS = ['ingestorApiToken', 'aiApiKey'] as const;
export type SecretId = (typeof SECRET_IDS)[number];

export interface SecretStatus {
  exists: boolean;
  /** The key could not be read, or works but could not be moved to its new place: why. */
  problem: string | null;
}

export const secrets = ref<Record<SecretId, SecretStatus>>({
  ingestorApiToken: { exists: false, problem: null },
  aiApiKey: { exists: false, problem: null },
});

const show = (next: Record<SecretId, SecretStatus> | null) => {
  if (next) secrets.value = next;
};

/**
 * Aether 3.x kept both keys in the `settings` of localStorage, so a stored state may still bring
 * them. Each one leaves it after Rust has it safe; if that fails it stays, and the next start
 * tries again.
 */
export async function startSecrets(): Promise<void> {
  const old = useSettingsStore().$state as unknown as Record<string, unknown>;
  for (const id of SECRET_IDS) {
    if (typeof old[id] !== 'string') continue;
    try {
      await invoke('secret_adopt', { secret: id, value: old[id] });
      delete old[id];
    } catch (error) {
      console.warn(`[Secrets] ${id} stays in its old place:`, error);
    }
  }
  await refreshSecrets();
}

/** Rust also moves a key when a settings file that was locked at start-up can be read again. */
export async function refreshSecrets(): Promise<void> {
  show(await invoke<Record<SecretId, SecretStatus> | null>('secrets_status'));
}

/** Rejects when it could not be saved, and then the previous key is still in use. */
export async function setSecret(id: SecretId, value: string): Promise<void> {
  show(await invoke<Record<SecretId, SecretStatus> | null>('secret_set', { secret: id, value }));
  delete (useSettingsStore().$state as unknown as Record<string, unknown>)[id];
}

export async function deleteSecret(id: SecretId): Promise<void> {
  show(await invoke<Record<SecretId, SecretStatus> | null>('secret_delete', { secret: id }));
  delete (useSettingsStore().$state as unknown as Record<string, unknown>)[id];
}

/** Both travel in an HTTP header, so a key is one word. Empty text means "no new key". */
export const isKey = (text: string) => /^[\x21-\x7e]{0,1024}$/.test(text);
