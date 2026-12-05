import { useEffect, useState } from 'preact/hooks';
import { en, type TranslationKey } from './en';
import { ru } from './ru';

export type Locale = 'en' | 'ru';
export type LanguagePreference = 'auto' | Locale;
export type { TranslationKey };

export interface LocaleMeta {
  code: string;
  nativeName: string;
  shortCode: string;
}

const LOCALE_REGISTRY: LocaleMeta[] = [
  { code: 'en', nativeName: 'English', shortCode: 'EN' },
  { code: 'ru', nativeName: 'Русский', shortCode: 'RU' },
];

export function getRegisteredLocales(): readonly LocaleMeta[] {
  return LOCALE_REGISTRY;
}

export function getNextCycledLanguage(
  current: LanguagePreference,
  locales: readonly LocaleMeta[] = LOCALE_REGISTRY
): LanguagePreference {
  const order: LanguagePreference[] = ['auto', ...locales.map((l) => l.code as Locale)];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length] ?? 'auto';
}

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
  en,
  ru,
};

const LANG_STORAGE_KEY = 'folio-reader-lang-v1';

function readPersistedLanguage(): LanguagePreference {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
      if (saved === 'en' || saved === 'ru' || saved === 'auto') {
        return saved;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return 'auto';
}

function persistLanguage(pref: LanguagePreference): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(LANG_STORAGE_KEY, pref);
    }
  } catch {
    // Ignore storage access errors.
  }
}

let currentPreference: LanguagePreference = readPersistedLanguage();
const listeners = new Set<() => void>();

export function detectBrowserLocale(): Locale {
  if (typeof navigator === 'undefined') {
    return 'en';
  }
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const lang of langs) {
    if (lang?.toLowerCase().startsWith('ru')) {
      return 'ru';
    }
  }
  return 'en';
}

export function getEffectiveLocale(pref: LanguagePreference = currentPreference): Locale {
  if (pref === 'auto') {
    return detectBrowserLocale();
  }
  return pref;
}

export function getLanguagePreference(): LanguagePreference {
  return currentPreference;
}

export function syncDocumentLanguage(pref: LanguagePreference = currentPreference): Locale {
  const resolved = getEffectiveLocale(pref);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = resolved;
  }
  return resolved;
}

syncDocumentLanguage(currentPreference);

export function setLanguagePreference(pref: LanguagePreference): void {
  currentPreference = pref;
  persistLanguage(pref);
  syncDocumentLanguage(pref);
  for (const listener of listeners) {
    listener();
  }
}

export function t(
  key: TranslationKey,
  params?: Record<string, string | number>,
  localeOverride?: Locale
): string {
  const locale = localeOverride ?? getEffectiveLocale();
  const template = DICTIONARIES[locale][key] ?? DICTIONARIES.en[key] ?? key;
  if (!params) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const val = params[name];
    return val === undefined ? `{${name}}` : String(val);
  });
}

export function useI18n(): {
  locale: Locale;
  preference: LanguagePreference;
  setPreference: (pref: LanguagePreference) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
} {
  const [, setTick] = useState(0);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return {
    locale: getEffectiveLocale(),
    preference: currentPreference,
    setPreference: setLanguagePreference,
    t: (key, params) => t(key, params),
  };
}
