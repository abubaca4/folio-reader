import { useLayoutEffect, useState } from 'preact/hooks';
import type { TranslationKey } from './en';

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

type Dictionary = Record<TranslationKey, string>;

const dictionaryLoaders: Record<Locale, () => Promise<Dictionary>> = {
  en: () => import('./en').then((module) => module.en),
  ru: () => import('./ru').then((module) => module.ru),
};

const dictionaries: Partial<Record<Locale, Dictionary>> = {};
const pendingLoads: Partial<Record<Locale, Promise<Dictionary | undefined>>> = {};
const LANG_STORAGE_KEY = 'folio-reader-lang-v1';

function loadDictionary(locale: Locale): Promise<Dictionary | undefined> {
  return (pendingLoads[locale] ??= dictionaryLoaders[locale]()
    .then(
      (dictionary) => (dictionaries[locale] = dictionary),
      () => undefined
    )
    .finally(() => {
      delete pendingLoads[locale];
    }));
}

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
let activeLocale: Locale | undefined;
let languageLoadFailed = false;
let latestRequest = 0;
let startup: Promise<boolean> | undefined;
let finishStartup: ((ready: boolean) => void) | undefined;
const listeners = new Set<() => void>();

function detectBrowserLocale(): Locale {
  if (typeof navigator === 'undefined') {
    return 'en';
  }
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const lang of langs) {
    const primary = lang?.toLowerCase().split('-')[0];
    if (primary === 'en' || primary === 'ru') return primary;
  }
  return 'en';
}

export function getPreferredLocale(): Locale {
  return currentPreference === 'auto' ? detectBrowserLocale() : currentPreference;
}

export function getLanguagePreference(): LanguagePreference {
  return currentPreference;
}

function notifyLanguageChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function activateLocale(locale: Locale, fallback = false): void {
  activeLocale = locale;
  languageLoadFailed = fallback;
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  notifyLanguageChange();
}

async function loadAndActivate(locale: Locale, request: number, preferenceChanged: boolean) {
  if (dictionaries[locale]) {
    if (activeLocale !== locale || preferenceChanged || languageLoadFailed) activateLocale(locale);
    return;
  }

  if (preferenceChanged) notifyLanguageChange();
  const dictionary = await loadDictionary(locale);
  if (request !== latestRequest) return;
  if (dictionary) {
    activateLocale(locale);
  } else if (!activeLocale && locale !== 'en') {
    const fallback = dictionaries.en ?? (await loadDictionary('en'));
    if (fallback && request === latestRequest) activateLocale('en', true);
  } else if (activeLocale && !languageLoadFailed) {
    languageLoadFailed = true;
    notifyLanguageChange();
  }
}

function applyPreference(pref: LanguagePreference, persist = false): Promise<void> {
  const preferenceChanged = pref !== currentPreference;
  currentPreference = pref;
  if (preferenceChanged) languageLoadFailed = false;
  if (persist) persistLanguage(pref);
  const request = ++latestRequest;
  return loadAndActivate(getPreferredLocale(), request, preferenceChanged).finally(() => {
    if (request === latestRequest) {
      finishStartup?.(activeLocale !== undefined);
      finishStartup = undefined;
    }
  });
}

export function initializeI18n(): Promise<boolean> {
  return (startup ??= new Promise((resolve) => {
    finishStartup = resolve;
    void applyPreference(currentPreference);
  }));
}

export function setLanguagePreference(pref: LanguagePreference): Promise<void> {
  return applyPreference(pref, true);
}

export function watchLanguageChanges(): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== LANG_STORAGE_KEY && event.key !== null) return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
    } catch {
      return;
    }
    void applyPreference(readPersistedLanguage());
  };
  const onBrowserLanguage = () => {
    if (currentPreference === 'auto') void applyPreference('auto');
  };
  const onOnline = () => {
    if (activeLocale !== getPreferredLocale()) {
      void applyPreference(currentPreference);
    }
  };

  window.addEventListener('storage', onStorage);
  window.addEventListener('languagechange', onBrowserLanguage);
  window.addEventListener('online', onOnline);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('languagechange', onBrowserLanguage);
    window.removeEventListener('online', onOnline);
  };
}

export function t(key: TranslationKey, params?: Record<string, string | number>): string {
  const template = dictionaries[activeLocale ?? 'en']?.[key] ?? dictionaries.en?.[key] ?? key;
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
  languageLoadFailed: boolean;
  setPreference: typeof setLanguagePreference;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
} {
  const [, setTick] = useState(0);

  useLayoutEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return {
    locale: activeLocale ?? 'en',
    preference: currentPreference,
    languageLoadFailed,
    setPreference: setLanguagePreference,
    t,
  };
}
