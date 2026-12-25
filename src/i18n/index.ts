import { useSettingsStore } from '../stores/settings';
import { el } from './el';
import { en } from './en';

/**
 * The language of the app, Greek or English (`settings.locale`, per PC). A template or a computed
 * that calls `t` follows a change at once. New screens use it; the older ones keep their texts
 * until they are moved over.
 */
export type MessageKey = keyof typeof el;
/** A key without its `.one` and `.other`. */
type CountedKey = { [K in MessageKey]: K extends `${infer Base}.one` ? Base : never }[MessageKey];
type Params = Record<string, string | number>;

const MESSAGES: Record<'el' | 'en', Record<MessageKey, string>> = { el, en };

/** In one pass: a name with braces in it stays as it is. */
export function t(key: MessageKey, params: Params = {}): string {
  return MESSAGES[useSettingsStore().locale][key].replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

/** The text for one or for many. Both languages say "many" for zero. */
export function tn(key: CountedKey, count: number, params: Params = {}): string {
  return t(`${key}.${count === 1 ? 'one' : 'other'}`, { count, ...params });
}
