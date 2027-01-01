// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { getLanguagePreference, setLanguagePreference } from '@/i18n';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import {
  clearFolioDBDataForTests,
  putCoverThumbnail,
  putCustomAsset,
  putPersistedProgressIndex,
  putPersistedTombstones,
  resetFolioDBForTests,
} from '@/storage/db';
import {
  applyRemoteSyncedSettings,
  loadDeviceSettings,
  loadReaderSettings,
  loadSyncedSettings,
  resetAllSettingsToDefaults,
  saveDeviceSettings,
  updateReaderSettings,
} from '@/storage/settingsStore';
import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { SettingsView } from './SettingsView';

afterEach(async () => {
  await clearFolioDBDataForTests();
  await resetFolioDBForTests();
});

function resizeSettingsViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  window.dispatchEvent(new Event('resize'));
}

it.each([
  {
    viewport: 1280,
    locale: 'en',
    title: 'Keyboard shortcuts',
    fontSize: 'Change text size',
    pageZoom: 'Zoom the page',
    wheel: 'Wheel',
  },
  {
    viewport: 390,
    locale: 'ru',
    title: 'Горячие клавиши',
    fontSize: 'Изменить размер текста',
    pageZoom: 'Изменить масштаб страницы',
    wheel: 'Колесо',
  },
] as const)('shows a read-only shortcut list at $viewport in $locale', async (entry) => {
  const width = window.innerWidth;
  const language = getLanguagePreference();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  try {
    resizeSettingsViewport(entry.viewport);
    await setLanguagePreference(entry.locale);
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-reader');
    expect(host.querySelector('#settings-group-shortcuts')?.textContent).toContain(entry.title);
    await click('#settings-group-shortcuts');
    expect(document.activeElement?.textContent).toBe(entry.title);
    const shortcuts = host.querySelector('[data-testid="settings-shortcuts"]')!;
    const rows = Array.from(shortcuts.querySelectorAll('dl > div'));
    const bindingsFor = (action: string) =>
      Array.from(
        rows
          .find((row) => row.querySelector('dt')?.firstChild?.textContent === action)
          ?.querySelectorAll('dd > span') ?? [],
        (binding) => binding.textContent
      );
    expect(bindingsFor(entry.fontSize)).toEqual([`Ctrl + ${entry.wheel}`]);
    expect(bindingsFor(entry.pageZoom)).toEqual([`Ctrl + ${entry.wheel}`, `Cmd + ${entry.wheel}`]);
    expect(shortcuts.textContent).toContain('PDF');
    expect(shortcuts.textContent).toContain('DjVu');
    expect(shortcuts.querySelector('button, input, select')).toBeNull();
    expect(host.querySelector('[data-testid="settings-draft-apply"]')).toBeNull();
    await click('[data-testid="settings-menu-back"]');
    expect(document.activeElement?.id).toBe('settings-group-shortcuts');
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    await setLanguagePreference(language);
  }
});

it.each([
  { viewport: 1280, locale: 'en', title: 'Appearance', themeMode: 'auto', value: 'Auto' },
  { viewport: 390, locale: 'ru', title: 'Оформление', themeMode: 'dark', value: 'Тёмная' },
  { viewport: 390, locale: 'en', title: 'Appearance', themeMode: 'light', value: 'Light' },
] as const)('shows a title-only Appearance row with $themeMode at $viewport', async (entry) => {
  const width = window.innerWidth;
  const language = getLanguagePreference();
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  updateReaderSettings((settings) => ({ ...settings, themeMode: entry.themeMode }));
  try {
    resizeSettingsViewport(entry.viewport);
    await setLanguagePreference(entry.locale);
    await act(() => render(h(SettingsView, {}), host));
    const appearance = host.querySelector<HTMLButtonElement>('#settings-section-appearance')!;
    expect(appearance.firstElementChild?.textContent).toBe(entry.title);
    await act(() => appearance.click());
    expect(host.querySelector('#settings-group-themeMode small')?.textContent).toBe(entry.value);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    await setLanguagePreference(language);
    resetAllSettingsToDefaults();
  }
});

it('opens Parser directly and applies its preferences only to this device', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const prompt = '[data-testid="settings-ask-document-layout"]';
  const externalImages = '[data-testid="settings-load-external-images"]';
  const brokenImages = () =>
    host.querySelector<HTMLSelectElement>('[data-testid="settings-broken-images"]')!;
  try {
    resizeSettingsViewport(390);
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-reader');
    await click('#settings-group-reading');
    expect(host.querySelector(prompt)).toBeNull();
    expect(host.querySelector(externalImages)).toBeNull();
    expect(brokenImages()).toBeNull();
    await click('[data-testid="settings-menu-back"]');
    await click('[data-testid="settings-menu-back"]');
    await click('#settings-section-parser');
    expect(host.querySelector<HTMLInputElement>(prompt)?.checked).toBe(false);
    expect(host.querySelector<HTMLInputElement>(externalImages)?.checked).toBe(false);
    expect(brokenImages().value).toBe('show');
    await click(prompt);
    await click(externalImages);
    await act(() => {
      brokenImages().value = 'skip';
      brokenImages().dispatchEvent(new Event('change', { bubbles: true }));
    });
    const synced = loadSyncedSettings();
    expect(loadDeviceSettings()).toMatchObject({
      askDocumentLayout: false,
      brokenImages: 'show',
      loadExternalImages: false,
    });
    await click('[data-testid="settings-draft-apply"]');
    expect(loadDeviceSettings()).toMatchObject({
      askDocumentLayout: true,
      brokenImages: 'skip',
      loadExternalImages: true,
    });
    expect(loadSyncedSettings()).toEqual(synced);

    expect(document.activeElement?.id).toBe('settings-section-parser');
    await click('#settings-section-parser');
    await click(prompt);
    await click('[data-testid="settings-menu-back"]');
    expect(document.activeElement?.id).toBe('settings-section-parser');
    expect(loadDeviceSettings().askDocumentLayout).toBe(true);

    await act(() => resizeSettingsViewport(1280));
    await click('#settings-section-parser');
    expect(host.querySelector<HTMLInputElement>(prompt)?.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>(externalImages)?.checked).toBe(true);
    expect(brokenImages().value).toBe('skip');
    await click(prompt);
    await click(externalImages);
    expect(loadDeviceSettings().askDocumentLayout).toBe(true);
    await click('[data-testid="settings-draft-apply"]');
    expect(loadDeviceSettings().askDocumentLayout).toBe(false);
    expect(loadDeviceSettings().loadExternalImages).toBe(false);
    expect(loadSyncedSettings()).toEqual(synced);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it.each([
  {
    viewport: 1280,
    locale: 'en',
    nextLocale: 'ru',
    cache: 'Cache Quota Limit',
    language: 'Language',
    general: 'General',
    nextGeneral: 'Общие',
    storage: '0 B',
  },
  {
    viewport: 390,
    locale: 'ru',
    nextLocale: 'en',
    cache: 'Лимит локального кэша',
    language: 'Язык',
    general: 'Общие',
    nextGeneral: 'General',
    storage: '0 Б',
  },
] as const)('edits cache and language in their parent sections at $viewport', async (entry) => {
  const width = window.innerWidth;
  const originalLanguage = getLanguagePreference();
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
    host.querySelector<T>(selector);
  const click = (selector: string) => act(() => find(selector)!.click());
  const apply = '[data-testid="settings-draft-apply"]';
  const cancel = '[data-testid="settings-draft-cancel"]';
  const back = '[data-testid="settings-menu-back"]';
  const cache = '[data-testid="device-cache-limit"]';
  const language = '[data-testid="settings-lang-select"]';
  const general = '#settings-section-general';
  const select = (selector: string) => find<HTMLSelectElement>(selector)!;
  const change = (selector: string, value: string) =>
    act(() => {
      select(selector).value = value;
      select(selector).dispatchEvent(new Event('change', { bubbles: true }));
    });
  try {
    resizeSettingsViewport(entry.viewport);
    await setLanguagePreference(entry.locale);
    await act(() => render(h(SettingsView, {}), host));
    expect(find('#settings-section-device small')!.textContent).toBe(entry.storage);
    await click('#settings-section-device');
    expect(select(cache).labels[0]?.querySelector('span')?.textContent).toBe(entry.cache);
    expect(Array.from(select(cache).options, ({ value }) => value)).toEqual([
      'auto',
      '500mb',
      '1gb',
      '2gb',
    ]);
    expect(find('#settings-group-service')?.previousElementSibling?.contains(select(cache))).toBe(
      true
    );
    expect(find(apply)).toBeNull();
    const synced = loadSyncedSettings();
    await change(cache, '1gb');
    expect(loadDeviceSettings().cacheLimitPreset).toBe('auto');
    await click(cancel);
    expect(document.activeElement).toBe(select(cache));
    expect(select(cache).value).toBe('auto');
    expect(find(apply)).toBeNull();

    await change(cache, '2gb');
    await click(apply);
    expect(document.activeElement).toBe(select(cache));
    expect(select(cache).value).toBe('2gb');
    expect(loadDeviceSettings().cacheLimitPreset).toBe('2gb');
    expect(loadSyncedSettings()).toEqual(synced);
    expect(find(apply)).toBeNull();
    await click('#settings-group-service');
    expect(find(cache)).toBeNull();
    await click(back);
    expect(document.activeElement?.id).toBe('settings-group-service');

    await change(cache, '500mb');
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    if (entry.viewport === 390) {
      expect(document.activeElement?.id).toBe('settings-section-device');
    } else {
      expect(document.activeElement).toBe(select(cache));
      expect(select(cache).value).toBe('2gb');
    }
    expect(loadDeviceSettings().cacheLimitPreset).toBe('2gb');
    expect(find(`${general} > span`)!.textContent).toBe(entry.general);
    await click(general);
    expect(select(language).labels[0]?.querySelector('span')?.textContent).toBe(entry.language);
    expect(
      find('#settings-group-advanced')?.previousElementSibling?.contains(select(language))
    ).toBe(true);
    expect(find(cancel)).toBeNull();
    await change(language, entry.nextLocale);
    expect(getLanguagePreference()).toBe(entry.locale);
    await click(cancel);
    expect(document.activeElement).toBe(select(language));
    expect(select(language).value).toBe(entry.locale);

    await change(language, entry.nextLocale);
    await click(apply);
    expect(getLanguagePreference()).toBe(entry.nextLocale);
    await vi.waitFor(() => {
      expect(find('#settings-panel-heading')?.textContent).toBe(entry.nextGeneral);
    });
    expect(document.activeElement).toBe(select(language));
    expect(find(apply)).toBeNull();
    await click('#settings-group-advanced');
    expect(find(language)).toBeNull();
    expect(find('[data-testid="settings-show-cloud-app-keys"]')).not.toBeNull();
    await click(back);
    expect(document.activeElement?.id).toBe('settings-group-advanced');
    if (entry.viewport === 390) await click(back);
    expect(find(`${general} > span`)!.textContent).toBe(entry.nextGeneral);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
    await setLanguagePreference(originalLanguage);
  }
});

it.each([
  { width: 1280, locale: 'en', label: 'ZIP filename encoding', auto: 'Auto' },
  { width: 390, locale: 'ru', label: 'Кодировка имён в ZIP', auto: 'Авто' },
] as const)('drafts the local ZIP filename encoding in $locale', async (entry) => {
  const width = window.innerWidth;
  const language = getLanguagePreference();
  const key = 'folio-reader-zip-codepage-v1';
  const previous = localStorage.getItem(key);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const select = () =>
    host.querySelector<HTMLSelectElement>('[data-testid="settings-zip-codepage"]')!;
  const apply = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="settings-draft-apply"]')!;
  const change = (value: string) =>
    act(() => {
      select().value = value;
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
  try {
    resizeSettingsViewport(entry.width);
    await setLanguagePreference(entry.locale);
    localStorage.setItem(key, 'cp866');
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-parser');
    expect(select().labels?.[0]?.querySelector('span')?.textContent).toBe(entry.label);
    const options = Array.from(select().options, (option) => [option.value, option.text] as const);
    expect(options.slice(0, 4)).toEqual([
      ['auto', entry.auto],
      ['utf-8', 'UTF-8'],
      ['cp866', 'CP866'],
      ['windows-1251', 'Windows-1251'],
    ]);
    expect(options).toContainEqual(['koi8-r', 'KOI8-R']);
    expect(options).toContainEqual(['shift_jis', 'SHIFT_JIS']);
    expect(options).toContainEqual(['windows-1252', 'Windows-1252']);
    expect(options.every(([value]) => !/^(utf-16|ibm866)/.test(value))).toBe(true);
    expect(select().value).toBe('cp866');
    expect(apply().disabled).toBe(true);

    await change('koi8-r');
    expect(localStorage.getItem(key)).toBe('cp866');
    await click('[data-testid="settings-draft-cancel"]');
    await click('#settings-section-parser');
    expect(select().value).toBe('cp866');
    await change('shift_jis');
    expect(apply().disabled).toBe(false);
    const synced = loadSyncedSettings();
    await act(() => apply().click());
    expect(localStorage.getItem(key)).toBe('shift_jis');
    expect(loadSyncedSettings()).toEqual(synced);
    await click('#settings-section-parser');
    expect(select().value).toBe('shift_jis');
    expect(apply().disabled).toBe(true);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
    await setLanguagePreference(language);
  }
});

it('falls back to Auto for invalid stored ZIP filename encodings', () => {
  const key = 'folio-reader-zip-codepage-v1';
  const previous = localStorage.getItem(key);
  try {
    for (const invalid of ['utf-16le', 'utf-16be', 'ibm866', 'unknown']) {
      localStorage.setItem(key, invalid);
      expect(loadSavedZipCodepage()).toBe('auto');
    }
  } finally {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it('keeps typography changes on cancellation and resets only after confirmation', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const before = loadDeviceSettings().desktopBodySizePx;
  saveDeviceSettings({ ...loadDeviceSettings(), desktopBodySizePx: 34 });
  const click = (id: string) =>
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
    });
  try {
    await act(() => render(h(SettingsView, {}), host));
    await act(() =>
      host.querySelector<HTMLButtonElement>('#settings-group-typographyReset')!.click()
    );
    await click('reset-all-typography');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(34);
    await act(() => {
      host
        .querySelector('[data-testid="confirm-dialog-cancel"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
    });
    expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(loadDeviceSettings().desktopBodySizePx).toBe(34);
    await click('reset-all-typography');
    await click('confirm-dialog-confirm');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(before);
  } finally {
    render(null, host);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('shows and edits all three font sizes in the active viewport profile', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const desktopSizes = { desktopBodySizePx: 42, desktopHeadingSizePx: 47, desktopStatusSizePx: 28 };
  saveDeviceSettings({ ...loadDeviceSettings(), ...desktopSizes });
  const groups = ['body', 'heading', 'status'] as const;
  const slider = (group: (typeof groups)[number]) =>
    host.querySelector<HTMLInputElement>(`[data-testid="${group}-font-size"]`)!;
  const click = async (element: HTMLElement) => {
    await act(() => {
      element.click();
    });
  };
  const selectFont = async (group: (typeof groups)[number]) => {
    if (slider(group)) return;
    const back = host.querySelector<HTMLButtonElement>('[data-testid="settings-menu-back"]');
    if (back && !host.querySelector('#settings-group-body')) await click(back);
    if (!host.querySelector('#settings-group-body')) {
      await click(host.querySelector<HTMLButtonElement>('#settings-section-text')!);
    }
    await click(host.querySelector<HTMLButtonElement>(`#settings-group-${group}`)!);
  };
  const readSize = (group: (typeof groups)[number]) => {
    const { min, max, value } = slider(group);
    return [Number(min), Number(max), Number(value)];
  };
  const readSizes = async () => {
    const sizes: number[][] = [];
    for (const group of groups) {
      await selectFont(group);
      sizes.push(readSize(group));
    }
    return sizes;
  };
  const setSize = async (group: (typeof groups)[number], value: number) => {
    const input = slider(group);
    input.value = String(value);
    await act(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-draft-apply"]')!);
  };
  try {
    resizeSettingsViewport(390);
    await act(() => render(h(SettingsView, {}), host));
    expect(host.querySelector('input[type=range]')).toBeNull();
    expect(await readSizes()).toEqual([
      [12, 35, 18],
      [14, 23, 22],
      [10, 26, 12],
    ]);
    await selectFont('body');
    await setSize('body', 34);
    await selectFont('heading');
    expect(slider('heading').max).toBe('40');
    await setSize('heading', 39);
    await selectFont('status');
    await setSize('status', 25);
    const mobileSizes = { mobileBodySizePx: 34, mobileHeadingSizePx: 39, mobileStatusSizePx: 25 };
    expect(loadDeviceSettings()).toMatchObject({ ...mobileSizes, ...desktopSizes });

    await act(() => resizeSettingsViewport(320));
    expect(await readSizes()).toEqual([
      [12, 29, 29],
      [14, 37, 37],
      [10, 22, 22],
    ]);
    expect(loadDeviceSettings()).toMatchObject(mobileSizes);

    await act(() => resizeSettingsViewport(768));
    expect(await readSizes()).toEqual([
      [12, 56, 42],
      [14, 64, 47],
      [10, 32, 28],
    ]);
    await selectFont('body');
    await setSize('body', 53);
    await selectFont('heading');
    await setSize('heading', 62);
    await selectFont('status');
    await setSize('status', 31);
    expect(loadDeviceSettings()).toMatchObject({
      ...mobileSizes,
      desktopBodySizePx: 53,
      desktopHeadingSizePx: 62,
      desktopStatusSizePx: 31,
    });

    await act(() => resizeSettingsViewport(390));
    expect(await readSizes()).toEqual([
      [12, 35, 34],
      [14, 40, 39],
      [10, 26, 25],
    ]);
    await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-menu-back"]')!);
    expect(document.activeElement?.id).toBe('settings-group-status');
    await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-menu-back"]')!);
    expect(document.activeElement?.id).toBe('settings-section-text');
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('previews mobile edits, discards cancelled groups and applies only edited fields', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const byId = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    host.querySelector<T>(`[data-testid="${id}"]`)!;
  const click = async (element: HTMLElement) => {
    await act(() => {
      element.click();
    });
  };
  const edit = async (input: HTMLInputElement, value: string) => {
    input.value = value;
    await act(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click(host.querySelector('#settings-section-text')!);
    await click(host.querySelector('#settings-group-body')!);
    expect(byId('settings-draft-apply').disabled).toBe(true);
    await edit(byId<HTMLInputElement>('body-font-size'), '24');
    expect(loadDeviceSettings().mobileBodySizePx).toBe(18);
    const preview = byId<HTMLElement>('settings-live-preview');
    expect(preview.querySelector('div')?.style.fontSize).toBe('24px');
    await click(byId('settings-draft-cancel'));
    expect(loadDeviceSettings().mobileBodySizePx).toBe(18);

    await click(host.querySelector('#settings-group-body')!);
    await edit(byId<HTMLInputElement>('body-font-size'), '25');
    const lineHeight = byId<HTMLInputElement>('body-line-height');
    await edit(lineHeight, '1.73');
    await act(() => {
      lineHeight.dispatchEvent(new FocusEvent('blur'));
    });
    expect(lineHeight.value).toBe('1.75');
    const step =
      byId<HTMLInputElement>('body-font-size').parentElement!.querySelector('button:last-child')!;
    for (const [type, clientY] of [
      ['pointerdown', 20],
      ['pointermove', 52],
      ['pointerup', 62],
    ] as const) {
      step.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientY })
      );
    }
    expect(byId<HTMLInputElement>('body-font-size').value).toBe('25');

    await act(() => {
      updateReaderSettings((latest) => ({
        ...latest,
        typography: { ...latest.typography, body: { ...latest.typography.body, italic: true } },
      }));
    });
    await click(byId('settings-draft-apply'));
    const saved = loadReaderSettings();
    expect(saved.mobileBodySizePx).toBe(25);
    expect(saved.typography.body).toMatchObject({ lineHeight: 1.75, italic: true });
  } finally {
    render(null, host);
    host.remove();
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    resetAllSettingsToDefaults();
  }
});

it('ignores a vertical swipe on background opacity and cancels a horizontal preview', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  updateReaderSettings((prev) => ({
    ...prev,
    lightProfile: {
      ...prev.lightProfile,
      backgroundAssetId: 'preview-image',
      backgroundOpacity: 0.25,
    },
  }));
  const click = async (id: string) => {
    await act(() => {
      host.querySelector<HTMLButtonElement>(`#${id}`)!.click();
    });
  };
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click('settings-section-appearance');
    await click('settings-group-light');
    const slider = host.querySelector<HTMLElement>('[data-testid="settings-background-slider"]')!;
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 32));
    slider.setPointerCapture = vi.fn();
    const pointer = async (type: string, clientX: number, clientY: number) => {
      await act(() => {
        slider.dispatchEvent(
          new PointerEvent(type, {
            pointerType: 'touch',
            pointerId: 7,
            button: 0,
            isPrimary: true,
            clientX,
            clientY,
          })
        );
      });
    };
    await pointer('pointerdown', 20, 20);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
    await pointer('pointermove', 22, 45);
    await pointer('pointermove', 80, 60);
    await pointer('pointerup', 80, 60);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');

    await pointer('pointerdown', 20, 20);
    await pointer('pointermove', 80, 22);
    expect(slider.getAttribute('aria-valuenow')).toBe('60');
    expect(loadReaderSettings().lightProfile.backgroundOpacity).toBe(0.25);
    await pointer('pointercancel', 80, 22);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
  } finally {
    render(null, host);
    host.remove();
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    resetAllSettingsToDefaults();
  }
});

it('navigates desktop sections while keeping one editor and a local preview', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const size = () => host.querySelector<HTMLInputElement>('[data-testid="body-font-size"]');
  const apply = '[data-testid="settings-draft-apply"]';
  const desktopSize = loadDeviceSettings().desktopBodySizePx;
  try {
    resizeSettingsViewport(1280);
    await act(() => render(h(SettingsView, {}), host));
    expect(host.querySelector('#settings-section-text')?.getAttribute('aria-current')).toBe('true');
    expect(size()).toBeNull();

    await act(() => resizeSettingsViewport(390));
    expect(host.querySelector('#settings-section-text')).not.toBeNull();
    expect(host.querySelector('#settings-group-body')).toBeNull();
    await act(() => resizeSettingsViewport(1280));

    await click('#settings-group-body');
    expect(document.activeElement?.id).toBe('settings-panel-heading');
    expect(host.querySelector('[data-testid="heading-font-size"]')).toBeNull();
    expect(size()?.type).toBe('range');
    await act(() => {
      size()!.value = '32';
      size()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      host.querySelector<HTMLElement>('[data-testid="settings-live-preview"] > div')?.style.fontSize
    ).toBe('32px');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(desktopSize);

    await act(() => resizeSettingsViewport(390));
    expect(size()?.type).toBe('number');
    await click('[data-testid="settings-draft-cancel"]');
    expect(document.activeElement?.id).toBe('settings-group-body');
    await click('[data-testid="settings-menu-back"]');
    expect(document.activeElement?.id).toBe('settings-section-text');

    await act(() => resizeSettingsViewport(1280));
    await click('#settings-group-body');
    expect(size()?.value).toBe(String(desktopSize));
    await act(() => {
      size()!.value = '33';
      size()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(apply);
    expect(loadDeviceSettings().desktopBodySizePx).toBe(33);
    expect(document.activeElement?.id).toBe('settings-group-body');

    await click('#settings-section-appearance');
    await click('#settings-group-dark');
    expect(host.querySelector('[data-testid="settings-live-preview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="preset-day-btn"]')).toBeNull();
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('copies, edits, switches and deletes named presets through Apply and Cancel', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const byId = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    host.querySelector<T>(`[data-testid="${id}"]`)!;
  const click = (id: string) => act(() => byId(id).click());
  const open = (id: string) => act(() => host.querySelector<HTMLButtonElement>(`#${id}`)!.click());
  const enter = (id: string, value: string) =>
    act(() => {
      const input = byId<HTMLInputElement>(id);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const color = () => byId<HTMLInputElement>('profile-color-bgColor');
  const presets = () => byId<HTMLSelectElement>('theme-preset-select');
  const presetOptions = () => Array.from(presets().options, (option) => option.value);
  const create = async (name: string) => {
    await click('theme-preset-copy');
    expect(document.activeElement).toBe(byId('theme-preset-name'));
    await enter('theme-preset-name', name);
    await click('theme-preset-create');
    expect(document.activeElement).toBe(byId('theme-preset-copy'));
  };
  updateReaderSettings((settings) => ({
    ...settings,
    lightProfile: { ...settings.lightProfile, bgColor: '#ddeeff' },
  }));
  try {
    resizeSettingsViewport(390);
    await act(() => render(h(SettingsView, {}), host));
    await open('settings-section-appearance');
    await open('settings-group-light');
    expect(color().disabled).toBe(false);
    expect(presetOptions()).toEqual(['']);
    expect(presets().options[0]?.disabled).toBe(true);
    await create('Original');
    expect(color().value).toBe('#ddeeff');
    await click('settings-draft-cancel');
    expect(loadReaderSettings().lightProfile.bgColor).toBe('#ddeeff');
    expect(loadReaderSettings().lightPresets).toEqual([]);
    await open('settings-group-light');
    await click('preset-day-btn');
    expect(color().disabled).toBe(true);
    expect(byId<HTMLSelectElement>('profile-bg-select').disabled).toBe(true);
    expect(byId('theme-preset-delete')).toBeNull();
    await click('preset-sepia-btn');
    const originalColor = color().value;
    await create('  Paper  ');
    expect(color().disabled).toBe(false);
    expect(color().value).toBe(originalColor);
    expect(presets().value).toBe('Paper');
    expect(presetOptions()).toEqual(['Paper']);
    expect(byId('preset-sepia-btn').getAttribute('aria-pressed')).toBe('false');
    await enter('profile-color-bgColor', '#aabbcc');
    await click('theme-preset-copy');
    await enter('theme-preset-name', 'paper');
    expect(byId('theme-preset-create').disabled).toBe(true);
    expect(byId('theme-preset-name').getAttribute('aria-invalid')).toBe('true');
    await enter('theme-preset-name', 'Paper copy');
    await click('theme-preset-create');
    expect(presets().value).toBe('Paper copy');
    expect(presetOptions()).toEqual(['Paper', 'Paper copy']);
    expect(color().value).toBe('#aabbcc');
    await enter('profile-color-bgColor', '#ccbbaa');
    await click('preset-sepia-btn');
    expect(color().value).toBe(originalColor);
    expect(presets().value).toBe('');
    expect(presetOptions()).toEqual(['', 'Paper', 'Paper copy']);
    expect(presets().options[0]?.disabled).toBe(true);
    await act(() => {
      presets().value = 'Paper';
      presets().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(color().value).toBe('#aabbcc');
    expect(loadReaderSettings().lightPresets).toEqual([]);
    await click('settings-draft-apply');
    expect(loadReaderSettings()).toMatchObject({
      lightProfile: { customPresetName: 'Paper', bgColor: '#aabbcc' },
      lightPresets: [
        { name: 'Paper', profile: { bgColor: '#aabbcc' } },
        { name: 'Paper copy', profile: { bgColor: '#ccbbaa' } },
      ],
      darkPresets: [],
    });

    await open('settings-group-light');
    await click('theme-preset-delete');
    expect(byId('preset-day-btn').getAttribute('aria-pressed')).toBe('true');
    await click('settings-draft-cancel');
    expect(loadReaderSettings().lightProfile.customPresetName).toBe('Paper');
    await open('settings-group-light');
    await click('theme-preset-delete');
    await click('settings-draft-apply');
    expect(loadReaderSettings().lightProfile.presetId).toBe('day');
    expect(loadReaderSettings().lightPresets.map(({ name }) => name)).toEqual(['Paper copy']);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('keeps a synced preset when an open draft creates a copy with the same name', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const apply = '[data-testid="settings-draft-apply"]';
  const conflict = '[data-testid="settings-preset-conflict"]';
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-appearance');
    await click('#settings-group-light');
    await click('[data-testid="theme-preset-copy"]');
    await act(() => {
      const input = host.querySelector<HTMLInputElement>('[data-testid="theme-preset-name"]')!;
      input.value = 'Paper';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('[data-testid="theme-preset-create"]');
    expect(host.querySelector<HTMLButtonElement>(apply)?.disabled).toBe(false);
    const remoteProfile = {
      ...loadSyncedSettings().lightProfile,
      presetId: 'custom',
      bgColor: '#aaaabb',
    } as const;
    await act(() => {
      applyRemoteSyncedSettings({ lightPresets: [{ name: 'paper', profile: remoteProfile }] });
    });
    expect(host.querySelector(conflict)?.getAttribute('role')).toBe('alert');
    expect(host.querySelector<HTMLButtonElement>(apply)?.disabled).toBe(true);
    await click('[data-testid="settings-draft-cancel"]');
    expect(host.querySelector(conflict)).toBeNull();
    expect(loadSyncedSettings().lightPresets).toMatchObject([
      { name: 'paper', profile: { bgColor: '#aaaabb' } },
    ]);
  } finally {
    render(null, host);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('applies textures only to custom profiles and clears them from inactive presets on deletion', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const assetId = 'texture';
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  try {
    await putCustomAsset({
      id: assetId,
      kind: 'background',
      name: 'Texture',
      fileName: 'texture.png',
      mimeType: 'image/png',
      blob: new Blob(['texture']),
      addedAt: 1,
    });
    updateReaderSettings((settings) => {
      const profile = { ...settings.darkProfile, presetId: 'custom' } as const;
      return {
        ...settings,
        darkProfile: { ...profile, customPresetName: 'Reading' },
        darkPresets: [
          { name: 'Reading', profile },
          { name: 'Inactive', profile: { ...profile, backgroundAssetId: assetId } },
        ],
      };
    });
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-appearance');
    await click('#settings-group-assets');
    const light = `[data-testid="apply-background-light-${assetId}"]`;
    const dark = `[data-testid="apply-background-dark-${assetId}"]`;
    await vi.waitFor(() => {
      expect(host.querySelector<HTMLButtonElement>(light)?.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>(dark)?.disabled).toBe(false);
    });
    await click(light);
    expect(loadReaderSettings().lightProfile.backgroundAssetId).toBeUndefined();
    await click(dark);
    expect(loadReaderSettings().darkProfile.backgroundAssetId).toBe(assetId);
    expect(loadReaderSettings().darkPresets[0]?.profile.backgroundAssetId).toBe(assetId);
    await click('.custom-asset-row button:last-child');
    await click('[data-testid="confirm-dialog-confirm"]');
    await vi.waitFor(() => {
      expect(loadReaderSettings().darkProfile.backgroundAssetId).toBeUndefined();
      expect(
        loadReaderSettings().darkPresets.map(({ profile }) => profile.backgroundAssetId)
      ).toEqual([undefined, undefined]);
    });
  } finally {
    render(null, host);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('displays full unpacked non-tombstone progressIndex count and byte size in App & Service Data stats', async () => {
  const entries: ProgressIndexEntry[] = [];
  for (let i = 1; i <= 210; i++) {
    entries.push({
      bookId: `bk_${i}`,
      contentHash: `hash_${i}`,
      pathSuffix: `Folder/Book_${i}.fb2`,
      fileName: `Book_${i}.fb2`,
      p: (i % 95) + 1,
      t: 1_000_000 + i,
      title: `Synced Novel ${i}`,
      author: `Author ${i}`,
    });
  }
  // Include one older tombstoned entry that should be excluded from the count
  entries.push({
    bookId: 'bk_deleted',
    contentHash: 'hash_del',
    pathSuffix: 'Deleted.fb2',
    fileName: 'Deleted.fb2',
    p: 10,
    t: 500,
  });
  await putPersistedTombstones({ bk_deleted: 1000 });
  await putPersistedProgressIndex(entries);
  await putCoverThumbnail({
    bookId: 'bk_1',
    blob: new Blob([new Uint8Array(1024)], { type: 'image/webp' }),
    mimeType: 'image/webp',
    width: 120,
    height: 180,
    updatedAt: 1_000_000,
  });
  await putCoverThumbnail({
    bookId: 'bk_2',
    blob: new Blob([new Uint8Array(1024)], { type: 'image/webp' }),
    mimeType: 'image/webp',
    width: 120,
    height: 180,
    updatedAt: 1_000_000,
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    await act(() => render(h(SettingsView, {}), host));
    await act(() => host.querySelector<HTMLButtonElement>('#settings-section-device')!.click());
    await act(() => host.querySelector<HTMLButtonElement>('#settings-group-service')!.click());
    await vi.waitFor(() => {
      const progressEl = host.querySelector('[data-testid="service-data-progress"]');
      expect(progressEl?.textContent).toContain('210 book(s)');
      // Unpacked JSON for 211 entries is ~35+ KB (must not be 0 B!)
      expect(progressEl?.textContent).not.toContain('(0 B)');
      expect(progressEl?.textContent).toMatch(/\d+(\.\d+)?\s*(KB|MB)/);
      const thumbsEl = host.querySelector('[data-testid="service-data-thumbnails"]');
      expect(thumbsEl?.textContent).toBe('Cover thumbnails: 2 (2.0 KB)');
    });
  } finally {
    render(null, host);
    host.remove();
  }
});
