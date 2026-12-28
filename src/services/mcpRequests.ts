import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { ref, shallowRef } from 'vue';
import type { AirGraphic } from '../lib/graphicsAir';
import type { TakenGraphic } from './graphicsAir';
import { showToast } from '../lib/toasts';
import { t } from '../i18n';

/**
 * What a program asks the operator for (src-tauri/src/mcp/requests.rs). The list is kept in Rust,
 * and so is the end of each one: what is here only draws it.
 */
export interface AirRequest {
  id: string;
  client: string;
  message: string;
  wish: 'take' | 'down';
  subject: {
    id: string;
    version: number;
    kind: string;
    name: string;
    folder: string;
    data: Record<string, unknown>;
    style: Record<string, unknown>;
    sha256: string;
    up: AirGraphic | null;
  };
  /** `going`: approved, and on its way. */
  state: 'waiting' | 'going';
  leftMs: number;
  /** On the clock of `performance.now()`. */
  endsAt: number;
}

/** The name of a program is what it says of itself. */
export function programName(client: string): string {
  if (/claude|anthropic/i.test(client)) return 'Claude';
  if (/chatgpt|openai/i.test(client)) return 'ChatGPT';
  return client.split('/')[0]!.slice(0, 18) || t('ask.someone');
}

/** The first one is on the card, the others wait behind it. */
export const airRequests = shallowRef<AirRequest[]>([]);
/** The one that the operator opened from the short line. */
export const openedRequest = ref<string | null>(null);

const END_IS_NEAR_MS = 1500;

function show(next: Omit<AirRequest, 'endsAt'>[]): void {
  const now = performance.now();
  const gone = airRequests.value.filter((old) => old.state === 'waiting' && !next.some((one) => one.id === old.id));
  airRequests.value = next.map((one) => ({ ...one, endsAt: now + one.leftMs }));
  for (const old of gone) {
    if (answered.delete(old.id) || old.endsAt - now > END_IS_NEAR_MS) continue;
    showToast(t('ask.expired'), 'info', { detail: t('ask.expiredDetail', { name: old.subject.name }) });
  }
}

const answered = new Set<string>();

export async function followRequests(): Promise<UnlistenFn> {
  let isTold = false;
  const stop = await listen<Omit<AirRequest, 'endsAt'>[]>('mcp://requests', (event) => {
    isTold = true;
    show(event.payload);
  });
  const first = await invoke<Omit<AirRequest, 'endsAt'>[]>('mcp_requests');
  // A list that came meanwhile is newer than this answer.
  if (!isTold) show(first);
  return () => {
    stop();
    airRequests.value = [];
  };
}

/** Rejects like a take, with a text for the operator and what may still come. */
export const approveRequest = ({ id, subject }: AirRequest) => {
  answered.add(id);
  return invoke<{ taken: TakenGraphic | null; lowered: AirGraphic | null }>('mcp_approve', { id, sha256: subject.sha256 });
};

export const putRequestAside = ({ id }: AirRequest, keep: boolean) => {
  answered.add(id);
  return invoke<{ isDeleted: boolean }>('mcp_put_aside', { id, keep });
};

/** `false`: the graphic is back in the bank, but the time of the request is over. */
export const bringRequestBack = ({ id }: AirRequest) => invoke<boolean>('mcp_bring_back', { id });
