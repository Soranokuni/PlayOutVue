import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { startsEngineAtLaunch } from '../engineStartup';
import { commandRegistry } from '../../services/commandRegistry';

const app = fs.readFileSync(path.resolve(__dirname, '../../App.vue'), 'utf-8');

describe('starting CasparCG with the app', () => {
    it('starts it only when nothing runs and the setting is on', () => {
        expect(startsEngineAtLaunch(false, true)).toBe(true);
        expect(startsEngineAtLaunch(false, false)).toBe(false);
        expect(startsEngineAtLaunch(true, true)).toBe(false);
        expect(startsEngineAtLaunch(true, false)).toBe(false);
    });

    it('connects also when the engine could not start', () => {
        const start = app.indexOf('if (startsEngineAtLaunch(');
        const branch = app.slice(start, app.indexOf('} else {', start));
        expect(branch.indexOf('.catch(')).toBeGreaterThan(-1);
        expect(branch.indexOf('.catch(')).toBeLessThan(branch.indexOf('.then(() => service.connect())'));
    });

    it('is the only thing App.vue asks at launch', () => {
        expect(app).toContain('if (startsEngineAtLaunch(isRunning, settings.casparAutoStart))');
        expect(app).not.toMatch(/casparAutoStart \|\|/);
    });
});

describe('the quick guide', () => {
    it('names no key that does something else', () => {
        const guide = app.slice(app.indexOf('const shortcutGuide'), app.indexOf('const workflowGuide'));
        expect(guide).toContain('Ctrl + D: duplicate');
        expect(guide).not.toContain('Shift + Arrow Down');
        expect(commandRegistry.get('rundown.duplicateSelected')?.defaultShortcut).toBe('Ctrl/Cmd+D');

        const bound = commandRegistry.getAll().map((c) => (c.defaultShortcut ?? '').replace('Ctrl/Cmd', 'Ctrl'));
        const named = Array.from(guide.matchAll(/Ctrl(?: \+ Shift)? \+ [A-Z]\b(?! ?rrow)/g)).map((m) => m[0].replace(/ /g, ''));
        expect(named.length).toBeGreaterThan(4);
        // The palette opens itself, it is not one of its own commands.
        expect(named.filter((key) => key !== 'Ctrl+K' && !bound.includes(key))).toEqual([]);
    });
});
