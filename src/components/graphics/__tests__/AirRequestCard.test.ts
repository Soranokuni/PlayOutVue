// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const heard = new Map<string, Set<(event: { payload: any }) => void>>();
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(),
  listen: vi.fn(async (name: string, handler: any) => {
    heard.set(name, (heard.get(name) ?? new Set()).add(handler));
    return () => heard.get(name)!.delete(handler);
  }),
}));

import { usePanelLayout } from '../../../composables/usePanelLayout';
import { useSettingsStore } from '../../../stores/settings';
import { clearToasts, runToastAction, toasts } from '../../../lib/toasts';
import { airRequests, followRequests, openedRequest } from '../../../services/mcpRequests';
import AirRequestCard from '../AirRequestCard.vue';

enableAutoUnmount(afterEach);

const subject = (id: string, more = {}) => ({
  id, version: 3, kind: 'lower_third', name: `Τίτλος ${id}`, folder: 'Ειδήσεις', data: { title: 'Κρήτη', subtitle: '' }, style: { color: '#123a5e' }, sha256: `sum-${id}`, up: null, ...more,
});
const request = (id: string, more = {}) => ({ id: `r-${id}`, client: 'claude-ai', message: 'Για το δελτίο', wish: 'take', subject: subject(id), state: 'waiting', leftMs: 120_000, ...more });
const up = (id: string) => ({ id, version: 1, kind: 'lower_third', name: `Παλιό ${id}`, layer: 36, since: 1, requestedBy: 'operator' });

let onAir: any[];
let answer: (cmd: string, args: any) => any;
let stop: () => void;
let card: VueWrapper;
const calls = (cmd: string) => invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args);
const tell = async (name: string, payload: any) => {
  for (const handler of heard.get(name) ?? []) handler({ payload });
  await flushPromises();
};
const open = async (requests: any[], rail = false) => {
  card = mount(AirRequestCard, { props: { rail }, attachTo: document.body });
  await flushPromises();
  await tell('mcp://requests', requests);
};
const arm = async () => { await vi.advanceTimersByTimeAsync(900); await flushPromises(); };
const yes = () => card.get('[data-testid=air-request-yes]');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  vi.stubGlobal('IntersectionObserver', undefined);
  setActivePinia(createPinia());
  useSettingsStore().airRequestView = 'card';
  openedRequest.value = null;
  onAir = [up('x')];
  answer = () => null;
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args: any) => {
    if (cmd === 'graphics_on_air') return onAir;
    if (cmd === 'mcp_requests') return [];
    if (cmd === 'bank_get') return subject(args.id);
    return answer(cmd, args);
  });
  stop = await followRequests();
});
afterEach(() => {
  stop();
  clearToasts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('says who asks, for what, what goes off, and how long it waits', async () => {
  await open([request('a'), request('b')]);
  const text = card.text();
  for (const part of ['Claude', 'προτείνει γραφικό', 'Τίτλος a', '«Για το δελτίο»', 'Φεύγει: Παλιό x', '+1', 'λήγει 2:00']) expect(text).toContain(part);
  expect(text).not.toContain('Τίτλος b');
  await vi.advanceTimersByTimeAsync(110_000);
  expect(card.text()).toContain('λήγει 0:10');
});

it('puts on air exactly what it shows, once, and only for the mouse', async () => {
  let done!: (value: any) => void;
  answer = (cmd) => (cmd === 'mcp_approve' ? new Promise((resolve) => { done = resolve; }) : null);
  await open([request('a')]);
  // A click that was meant for what stood there before.
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve')).toEqual([]);
  await arm();
  // Enter and Space.
  await yes().trigger('click', { detail: 0 });
  expect(calls('mcp_approve')).toEqual([]);
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve')).toEqual([{ id: 'r-a', sha256: 'sum-a' }]);
  await tell('mcp://requests', [request('a', { state: 'going' })]);
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve')).toHaveLength(1);
  done({ taken: { graphic: { ...up('a'), name: 'Τίτλος a' }, replaced: [up('x')], stillUp: null }, lowered: null });
  await tell('mcp://requests', []);
  expect(card.find('[data-testid=air-request]').exists()).toBe(false);
  expect(toasts.value.map((toast) => toast.message).join()).toContain('Τίτλος a');
});

it('the next one is not approved by a second click', async () => {
  await open([request('a'), request('b')]);
  await arm();
  await yes().trigger('click', { detail: 1 });
  await tell('mcp://requests', [request('b')]);
  await yes().trigger('click', { detail: 2 });
  expect(calls('mcp_approve').map((args) => args.id)).toEqual(['r-a']);
  await arm();
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve').map((args) => args.id)).toEqual(['r-a', 'r-b']);
});

it('the second click of a double click is not a second answer', async () => {
  for (const [button, cmd] of [['yes', 'mcp_approve'], ['save', 'mcp_put_aside'], ['no', 'mcp_put_aside']] as const) {
    let go: (value: unknown) => void = () => {};
    answer = () => new Promise((resolve) => { go = resolve; });
    await open([request('a')]);
    await arm();
    invoke.mockClear();
    for (const detail of [1, 2]) await card.get(`[data-testid=air-request-${button}]`).trigger('click', { detail });
    expect(calls(cmd), button).toHaveLength(1);
    go(cmd === 'mcp_approve' ? { taken: null, lowered: null } : { isDeleted: false });
    await flushPromises();
    card.unmount();
  }
});

it('what went on air while the list was asked for is not lost', async () => {
  let send: (value: unknown) => void = () => {};
  invoke.mockImplementation((cmd: string, args: any) => (cmd === 'graphics_on_air' ? new Promise((resolve) => { send = resolve; }) : Promise.resolve(cmd === 'bank_get' ? subject(args.id) : [])));
  await open([request('a')]);
  await tell('graphics://air', [up('new')]);
  send([up('old')]);
  await flushPromises();
  expect(card.text()).toContain('Φεύγει: Παλιό new');
});

it('never takes the focus', async () => {
  const field = document.body.appendChild(document.createElement('input'));
  field.focus();
  await open([request('a')]);
  await arm();
  expect(document.activeElement).toBe(field);
  await tell('mcp://requests', []);
  expect(document.activeElement).toBe(field);
  field.remove();
});

it('Save keeps it and Refuse can be undone', async () => {
  answer = (cmd) => (cmd === 'mcp_put_aside' ? { isDeleted: true } : null);
  await open([request('a'), request('b')]);
  await arm();
  await card.get('[data-testid=air-request-save]').trigger('click');
  await flushPromises();
  await tell('mcp://requests', [request('b')]);
  await arm();
  await card.get('[data-testid=air-request-no]').trigger('click');
  await flushPromises();
  expect(calls('mcp_put_aside')).toEqual([{ id: 'r-a', keep: true }, { id: 'r-b', keep: false }]);
  const refused = toasts.value.find((toast) => toast.message.startsWith('Απορρίφθηκε'))!;
  expect(refused.detail).toContain('τράπεζα');
  runToastAction(refused.id);
  await flushPromises();
  expect(calls('mcp_bring_back')).toEqual([{ id: 'r-b' }]);
});

it.each([
  [true, []],
  [false, ['Είναι στην τράπεζα: Τίτλος a']],
])('the undo of a refusal says what it did (the card is back: %s)', async (isBack, said) => {
  answer = (cmd) => (cmd === 'mcp_put_aside' ? { isDeleted: true } : cmd === 'mcp_bring_back' ? isBack : null);
  await open([request('a')]);
  await arm();
  await card.get('[data-testid=air-request-no]').trigger('click');
  await tell('mcp://requests', []);
  runToastAction(toasts.value[0]!.id);
  await flushPromises();
  expect(toasts.value.map((toast) => toast.message)).toEqual(said);
});

it('a list that comes while the first one is still asked for is not lost', async () => {
  stop();
  let first!: (list: any[]) => void;
  invoke.mockImplementation((cmd: string) => (cmd === 'mcp_requests' ? new Promise((resolve) => (first = resolve)) : Promise.resolve([])));
  const following = followRequests();
  await flushPromises();
  await tell('mcp://requests', [request('b')]);
  first([]);
  stop = await following;
  expect(airRequests.value.map((one) => one.id)).toEqual(['r-b']);
});

it('one that ends by itself says so, and one that the client took back does not', async () => {
  await open([request('a', { leftMs: 1000 }), request('b')]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(yes().attributes('disabled')).toBeDefined();
  await tell('mcp://requests', [request('b', { leftMs: 119_000 })]);
  expect(toasts.value.map((toast) => toast.message)).toEqual(['Έληξε χωρίς απάντηση']);
  clearToasts();
  await tell('mcp://requests', []);
  expect(toasts.value).toEqual([]);
});

it('a low window has one line, which opens the card of this one only', async () => {
  useSettingsStore().airRequestView = 'auto';
  vi.stubGlobal('innerHeight', 700);
  await open([request('a'), request('b')]);
  expect(card.find('[data-testid=air-request]').exists()).toBe(false);
  await card.get('[data-testid=air-request-line]').trigger('click');
  expect(card.find('[data-testid=air-request]').exists()).toBe(true);
  await tell('mcp://requests', [request('b')]);
  expect(card.find('[data-testid=air-request-line]').exists()).toBe(true);
});

it('a double click on the line opens the card and answers nothing', async () => {
  useSettingsStore().airRequestView = 'line';
  await open([request('a')]);
  await arm();
  await card.get('[data-testid=air-request-line]').trigger('click', { detail: 1 });
  for (const button of ['yes', 'save', 'no']) await card.get(`[data-testid=air-request-${button}]`).trigger('click', { detail: 2 });
  expect([...calls('mcp_approve'), ...calls('mcp_put_aside')]).toEqual([]);
  await arm();
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve')).toHaveLength(1);
});

it('unfolding the library makes the buttons wait again', async () => {
  await open([request('a')]);
  await arm();
  const { toggleLibraryCollapsed } = usePanelLayout();
  toggleLibraryCollapsed();
  await arm();
  toggleLibraryCollapsed();
  await flushPromises();
  await yes().trigger('click', { detail: 1 });
  expect(calls('mcp_approve')).toEqual([]);
});

it('what a program wrote is text, never a part of the page', async () => {
  await open([request('a', { client: '<img src=x>', message: '<b onclick=alert(1)>x</b>', subject: subject('a', { name: '<script>1</script>' }) })]);
  expect(card.element.parentElement!.querySelector('img, script, [onclick]')).toBeNull();
  expect(card.text()).toContain('<b onclick=alert(1)>');
});
