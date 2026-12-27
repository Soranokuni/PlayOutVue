// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

const stop = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn(async (_name: string, _handler: unknown) => stop));
const invoke = vi.hoisted(() => vi.fn());
const loaded = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('../mcpWindow', () => {
  loaded();
  return { answerMcp: () => listen('mcp://ask', () => {}) };
});

import { appProfile, loadAppProfile, saveAppProfile } from '../appProfile';

const answers = (mcp: boolean) => invoke.mockResolvedValue({ ...appProfile.value, modules: { ...appProfile.value.modules, mcp } });
const settle = () => new Promise((done) => setTimeout(done, 20));

it('the window answers programs only while the module is on, and loads nothing for it before', async () => {
  answers(false);
  await loadAppProfile();
  await settle();
  expect([loaded.mock.calls.length, listen.mock.calls.length]).toEqual([0, 0]);

  answers(true);
  await saveAppProfile({});
  await saveAppProfile({});
  await settle();
  expect([loaded.mock.calls.length, listen.mock.calls.length, stop.mock.calls.length]).toEqual([1, 1, 0]);

  answers(false);
  await saveAppProfile({});
  await settle();
  expect(stop).toHaveBeenCalledTimes(1);

  // Off before it was on.
  answers(true);
  void saveAppProfile({});
  answers(false);
  await saveAppProfile({});
  await settle();
  expect([listen.mock.calls.length, stop.mock.calls.length]).toEqual([2, 2]);
});
