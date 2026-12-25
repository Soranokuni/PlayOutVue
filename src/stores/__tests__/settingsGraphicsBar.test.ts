import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import { sanitizeSettingsState, useSettingsStore } from '../settings';

describe('the settings of the graphics bar and the language', () => {
  const defaults = () => JSON.parse(JSON.stringify(useSettingsStore().$state)) as Record<string, any>;
  beforeEach(() => setActivePinia(createPinia()));

  it('start closed and in Greek, also for settings from before they existed', () => {
    const { locale: _l, graphicsBarView: _v, graphicsBarOpensWith: _o, ...older } = defaults();
    expect(sanitizeSettingsState({ ...older, casparOscPort: 6300 } as Record<string, any>, defaults())).toMatchObject({
      locale: 'el',
      graphicsBarView: 'closed',
      graphicsBarOpensWith: 'pictures',
      casparOscPort: 6300,
    });
  });

  it('keep a good value and drop any other', () => {
    const good = { locale: 'en', graphicsBarView: 'names', graphicsBarOpensWith: 'names' };
    expect(sanitizeSettingsState({ ...defaults(), ...good }, defaults())).toMatchObject(good);
    const bad = { locale: 'fr', graphicsBarView: 'cards', graphicsBarOpensWith: 'closed' };
    expect(sanitizeSettingsState({ ...defaults(), ...bad }, defaults())).toMatchObject({
      locale: 'el',
      graphicsBarView: 'closed',
      graphicsBarOpensWith: 'pictures',
    });
  });
});
