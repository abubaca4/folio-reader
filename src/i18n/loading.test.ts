import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const storageKey = 'folio-reader-lang-v1';

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock('./en');
  vi.doUnmock('./ru');
  vi.restoreAllMocks();
  localStorage.clear();
});

function delayRussianDictionary() {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.doMock('./ru', async () => {
    await blocked;
    return vi.importActual<typeof import('./ru')>('./ru');
  });
  return release;
}

async function mountNotices() {
  const { AppBanners } = await import('../pwa/AppBanners');
  const host = document.createElement('div');
  act(() => render(h(AppBanners, { showUpdate: false }), host));
  return {
    notice: () => host.querySelector('[data-testid="language-load-notice"]'),
    unmount: () => act(() => render(null, host)),
  };
}

it.each([
  { browsers: ['ru-RU'], preference: null, locale: 'ru' },
  { browsers: ['ru-RU'], preference: 'en', locale: 'en' },
  { browsers: ['en-US'], preference: 'ru', locale: 'ru' },
  { browsers: ['fr-FR'], preference: 'auto', locale: 'en' },
  { browsers: ['en-US', 'ru-RU'], preference: 'auto', locale: 'en' },
  { browsers: ['fr-FR', 'RU-ru', 'en-US'], preference: 'auto', locale: 'ru' },
  { browsers: ['run', 'en-US'], preference: 'auto', locale: 'en' },
] as const)('loads only $locale for $browsers with preference $preference', async (testCase) => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(testCase.browsers);
  if (testCase.preference) localStorage.setItem(storageKey, testCase.preference);
  const loadEn = vi.fn(async () => vi.importActual<typeof import('./en')>('./en'));
  const loadRu = vi.fn(async () => vi.importActual<typeof import('./ru')>('./ru'));
  vi.doMock('./en', loadEn);
  vi.doMock('./ru', loadRu);
  const { initializeI18n } = await import('./index');

  expect(loadEn).not.toHaveBeenCalled();
  expect(loadRu).not.toHaveBeenCalled();
  expect(await initializeI18n()).toBe(true);
  expect(loadEn).toHaveBeenCalledTimes(testCase.locale === 'en' ? 1 : 0);
  expect(loadRu).toHaveBeenCalledTimes(testCase.locale === 'ru' ? 1 : 0);
  expect(document.documentElement.lang).toBe(testCase.locale);
});

it('can start in the most recent language while the first dictionary is still pending', async () => {
  localStorage.setItem(storageKey, 'ru');
  const release = delayRussianDictionary();
  const { initializeI18n, setLanguagePreference, t } = await import('./index');

  const starting = initializeI18n();
  try {
    await setLanguagePreference('en');
    expect(await starting).toBe(true);
    expect(t('nav.library')).toBe('Library');
  } finally {
    release();
  }
});

it('keeps the active locale while loading and lets the latest choice win', async () => {
  localStorage.setItem(storageKey, 'en');
  const release = delayRussianDictionary();
  const { initializeI18n, setLanguagePreference, getLanguagePreference, t } =
    await import('./index');
  await initializeI18n();

  const switching = setLanguagePreference('ru');
  expect(getLanguagePreference()).toBe('ru');
  expect(localStorage.getItem(storageKey)).toBe('ru');
  expect(document.documentElement.lang).toBe('en');
  expect(t('nav.library')).toBe('Library');
  await setLanguagePreference('en');
  release();
  await switching;
  expect(document.documentElement.lang).toBe('en');
  expect(t('nav.library')).toBe('Library');
  await setLanguagePreference('ru');
  expect(t('nav.library')).toBe('Библиотека');
});

it('reports when neither dictionary can start the app', async () => {
  localStorage.setItem(storageKey, 'ru');
  const unavailable = () => {
    throw new Error('Dictionary unavailable');
  };
  vi.doMock('./ru', unavailable);
  vi.doMock('./en', unavailable);
  const { getPreferredLocale, initializeI18n } = await import('./index');

  expect(await initializeI18n()).toBe(false);
  expect(getPreferredLocale()).toBe('ru');
});

it('falls back at startup and retries a failed locale after the connection returns', async () => {
  localStorage.setItem(storageKey, 'ru');
  vi.doMock('./ru', () => {
    throw new Error('Russian dictionary unavailable');
  });
  const { initializeI18n, getLanguagePreference, t, watchLanguageChanges } =
    await import('./index');
  expect(await initializeI18n()).toBe(true);
  expect(getLanguagePreference()).toBe('ru');
  expect(t('nav.library')).toBe('Library');
  expect(document.documentElement.lang).toBe('en');

  const stop = watchLanguageChanges();
  const { notice, unmount } = await mountNotices();
  try {
    expect(notice()?.textContent).toContain('Could not load the selected language.');
    expect(notice()?.querySelector('button')?.textContent).toBe('Reload');
    vi.doUnmock('./ru');
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(t('nav.library')).toBe('Библиотека'));
    await vi.waitFor(() => expect(notice()).toBeNull());
    expect(localStorage.getItem(storageKey)).toBe('ru');
    expect(document.documentElement.lang).toBe('ru');
  } finally {
    unmount();
    stop();
  }
});

it('preserves the active locale on failure and applies changes from storage and browser settings', async () => {
  localStorage.setItem(storageKey, 'ru');
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU']);
  vi.doMock('./en', () => {
    throw new Error('English dictionary unavailable');
  });
  const { initializeI18n, setLanguagePreference, getLanguagePreference, t, watchLanguageChanges } =
    await import('./index');
  await initializeI18n();
  const stop = watchLanguageChanges();
  const { notice, unmount } = await mountNotices();
  try {
    await act(() => setLanguagePreference('en'));
    expect(localStorage.getItem(storageKey)).toBe('en');
    expect(t('nav.library')).toBe('Библиотека');
    expect(document.documentElement.lang).toBe('ru');
    expect(notice()?.textContent).toContain('Не удалось загрузить выбранный язык.');
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    notice()?.querySelector('button')?.click();
    expect(reload).toHaveBeenCalledOnce();

    vi.doUnmock('./en');
    localStorage.removeItem(storageKey);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey }));
    });
    expect(getLanguagePreference()).toBe('auto');
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(notice()).toBeNull();
    languages.mockReturnValue(['en-US']);
    window.dispatchEvent(new Event('languagechange'));
    await vi.waitFor(() => expect(t('nav.library')).toBe('Library'));
    expect(document.documentElement.lang).toBe('en');
  } finally {
    unmount();
    stop();
  }
});
