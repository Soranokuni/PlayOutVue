import { ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';

/**
 * How much of this PC Aether may use, and which optional parts it has.
 *
 * `runtime_config.json` on the Rust side holds the truth, because services start before this
 * window does. The window asks and requests a change; it never keeps a copy of its own on disk.
 */
export type ProfileId = 'light' | 'normal' | 'full';

export interface AppModules {
  studio: boolean;
  mcp: boolean;
  scenes3d: boolean;
  program_preview: boolean;
}

export interface AppProfile {
  profile: ProfileId;
  /** False until somebody picks a profile on this PC. */
  chosen: boolean;
  /** What suits this PC. Aether only says it. */
  suggested: ProfileId;
  modules: AppModules;
  /** The settings file could not be read at start-up: what happened to it. */
  problem: string | null;
}

export const appProfile = ref<AppProfile>({
  profile: 'normal',
  chosen: true,
  suggested: 'normal',
  modules: { studio: true, mcp: false, scenes3d: false, program_preview: false },
  problem: null,
});

let stopAnswering: Promise<() => void> | null = null;

/** The MCP server asks the window about the rundown. Without the module the code for that is not even loaded. */
function followMcp(isOn: boolean): void {
  if (isOn === !!stopAnswering) return;
  if (!isOn) {
    void stopAnswering?.then((stop) => stop());
    stopAnswering = null;
    return;
  }
  const answering = import('./mcpWindow').then(({ answerMcp }) => answerMcp());
  stopAnswering = answering;
  answering.catch((error) => {
    if (stopAnswering === answering) stopAnswering = null;
    console.warn('[MCP] The window cannot answer about the rundown', error);
  });
}

/** The stylesheet switches blur and motion off for the light profile. */
function show(next: AppProfile | null): void {
  if (!next) return;
  appProfile.value = next;
  document.documentElement.setAttribute('data-app-profile', next.profile);
  followMcp(next.modules.mcp);
}

export async function loadAppProfile(): Promise<void> {
  show(await invoke<AppProfile | null>('get_app_profile'));
}

/** Rejects when it could not be written, and then nothing changed. */
export async function saveAppProfile(change: { profile?: ProfileId; modules?: AppModules }): Promise<void> {
  show(await invoke<AppProfile | null>('set_app_profile', change));
}
