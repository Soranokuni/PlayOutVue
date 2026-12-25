// @vitest-environment happy-dom
// 3.x started a stopped engine whatever the setting said. A station that upgrades
// and never touched the setting must not be left without an engine.
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, defineStore } from 'pinia';
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate';
import { useSettingsStore } from '../settings';

const newPinia = () => {
    const pinia = createPinia();
    pinia.use(piniaPluginPersistedstate);
    createApp({}).use(pinia);
    return pinia;
};

const openV4 = () => useSettingsStore(newPinia());

/** The settings store of 3.x, as far as this matters: it does not know the new field. */
const openV3 = () => defineStore('settings', {
    state: () => ({ casparAutoStart: false, casparcgExecutablePath: '', debugMode: false }),
    persist: true,
})(newPinia());

const stored = () => JSON.parse(localStorage.getItem('settings') || 'null');

describe('starting the engine after an upgrade from 3.x', () => {
    beforeEach(() => localStorage.clear());

    it('turns on for a station that never touched it', () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false, casparcgExecutablePath: 'D:/CasparCG/casparcg.exe' }));
        expect(openV4().casparAutoStart).toBe(true);
    });

    it('stays on for a station that had turned it on, and at the next start', () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: true }));
        expect(openV4().casparAutoStart).toBe(true);
        expect(openV4().casparAutoStart).toBe(true);
    });

    it('turns on when the stored settings are too old to have the field', () => {
        localStorage.setItem('settings', JSON.stringify({ casparcgExecutablePath: 'D:/CasparCG/casparcg.exe' }));
        expect(openV4().casparAutoStart).toBe(true);
    });

    it('decides once: off after the first start stays off at every later one', async () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false }));
        openV4().casparAutoStart = false;
        await nextTick();
        expect(openV4().casparAutoStart).toBe(false);
        expect(openV4().casparAutoStart).toBe(false);
    });

    it('turns on also when 3.x found the engine by itself, with no path in the settings', () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false, casparcgExecutablePath: '' }));
        expect(openV4().casparAutoStart).toBe(true);
    });

    it('turns on for a station that never changed a setting and has only its rundown', () => {
        localStorage.setItem('rundown', '{}');
        expect(openV4().casparAutoStart).toBe(true);
    });

    // This save comes before the keys move to Windows Credential Manager.
    it('leaves the keys of 3.x where they are until they are safe', () => {
        localStorage.setItem('settings', JSON.stringify({ ingestorApiToken: 'test-token', aiApiKey: 'test-key' }));
        openV4();
        expect(stored()).toMatchObject({ casparAutoStart: true, ingestorApiToken: 'test-token', aiApiKey: 'test-key' });
    });

    it('stays off in a new installation that got a rundown and no setting', () => {
        openV4();
        localStorage.setItem('rundown', '{}');
        expect(openV4().casparAutoStart).toBe(false);
    });

    it('stays off in a new installation, also after the next start', async () => {
        const first = openV4();
        expect(first.casparAutoStart).toBe(false);
        first.casparcgExecutablePath = 'D:/CasparCG/casparcg.exe';
        await nextTick();
        expect(openV4().casparAutoStart).toBe(false);
    });

    it('stays off when the operator turned it off', async () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false }));
        const settings = openV4();
        settings.casparAutoStart = false;
        await nextTick();
        expect(stored().casparAutoStart).toBe(false);
        expect(openV4().casparAutoStart).toBe(false);
    });

    it('keeps what the operator chose through a return to 3.x and back', async () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false }));
        openV4().casparAutoStart = false;
        await nextTick();

        const old = openV3();
        old.debugMode = true;
        await nextTick();
        expect(stored().debugMode).toBe(true);
        expect(openV4().casparAutoStart).toBe(false);
    });

    it('stays on through a return to 3.x and back when nobody touched it', async () => {
        localStorage.setItem('settings', JSON.stringify({ casparAutoStart: false }));
        openV4();
        const old = openV3();
        old.debugMode = true;
        await nextTick();
        expect(openV4().casparAutoStart).toBe(true);
    });
});
