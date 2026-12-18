import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { describe, expect, it } from 'vitest';
import { en, type TranslationKey } from './en';
import {
  getEffectiveLocale,
  setLanguagePreference,
  syncDocumentLanguage,
  t,
  useI18n,
} from './index';
import { ru } from './ru';

describe('i18n', () => {
  it('updates the language without invalidating effects that depend on the translator', () => {
    const host = document.createElement('div');
    const translators: ReturnType<typeof useI18n>['t'][] = [];
    function Label() {
      const { t } = useI18n();
      translators.push(t);
      return t('reader.chapterOf', { current: 2, total: 10 });
    }
    try {
      setLanguagePreference('en');
      act(() => render(h(Label, {}), host));
      expect(host.textContent).toBe('Chapter 2 of 10');
      act(() => setLanguagePreference('ru'));
      expect(host.textContent).toBe('Глава 2 из 10');
      expect(translators.at(-1)).toBe(translators[0]);
    } finally {
      render(null, host);
      setLanguagePreference('auto');
    }
  });

  it('has 100% key parity between en and ru', () => {
    const enKeys = Object.keys(en).sort();
    const ruKeys = Object.keys(ru).sort();
    expect(ruKeys).toEqual(enKeys);
    for (const key of enKeys as TranslationKey[]) {
      expect(ru[key].trim().length).toBeGreaterThan(0);
    }
  });

  it('interpolates parameters, switches language cleanly, and syncs <html lang>', () => {
    setLanguagePreference('en');
    expect(getEffectiveLocale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('reader.chapterOf', { current: 2, total: 10 })).toBe('Chapter 2 of 10');

    setLanguagePreference('ru');
    expect(getEffectiveLocale()).toBe('ru');
    expect(document.documentElement.lang).toBe('ru');
    expect(t('reader.chapterOf', { current: 2, total: 10 })).toBe('Глава 2 из 10');

    document.documentElement.lang = 'xx';
    expect(syncDocumentLanguage('ru')).toBe('ru');
    expect(document.documentElement.lang).toBe('ru');

    setLanguagePreference('auto');
    expect(document.documentElement.lang).toBe(getEffectiveLocale());
  });
});
