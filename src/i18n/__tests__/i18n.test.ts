import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import { computed } from 'vue';
import { useSettingsStore } from '../../stores/settings';
import { el } from '../el';
import { en } from '../en';
import { t, tn } from '../index';

const SRC = join(process.cwd(), 'src');

/** The code of the app: no tests, and not the messages themselves. */
function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' || full === join(SRC, 'i18n') ? [] : sources(full);
    return /\.(vue|ts)$/.test(entry) ? [readFileSync(full, 'utf8')] : [];
  });
}

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('the two languages', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('have the same keys, the same placeholders and no empty text', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(el).sort());
    for (const [key, text] of Object.entries(el)) {
      const other = en[key as keyof typeof en];
      expect(text.trim() && other.trim(), key).not.toBe('');
      expect(placeholders(other), key).toEqual(placeholders(text));
    }
  });

  it('have every key that the code asks for, and no key that it does not', () => {
    const code = sources().join('\n');
    const asked = [...code.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1]!);
    const counted = [...code.matchAll(/\btn\(\s*'([^']+)'/g)].flatMap((match) => [`${match[1]}.one`, `${match[1]}.other`]);
    expect(asked.length).toBeGreaterThan(20);
    expect([...asked, ...counted].filter((key) => !(key in el))).toEqual([]);
    const unused = Object.keys(el).filter((key) => !counted.includes(key) && !code.includes(`'${key}'`));
    expect(unused).toEqual([]);
  });

  it('starts in Greek and follows a change at once', () => {
    const label = computed(() => t('bar.favorites'));
    expect(label.value).toBe('Αγαπημένα');
    useSettingsStore().locale = 'en';
    expect(label.value).toBe('Favourites');
  });

  it('says one and many, and leaves a name with braces as it is', () => {
    expect([0, 1, 2].map((count) => tn('air.allLoweredDetail', count).split(' ').slice(0, 3).join(' '))).toEqual([
      'Ήταν 0 γραφικά.',
      'Ήταν 1 γραφικό.',
      'Ήταν 2 γραφικά.',
    ]);
    expect(t('card.replaces', { name: '{name} $& {count}' })).toBe('Βγάζει το «{name} $& {count}»');
  });
});
