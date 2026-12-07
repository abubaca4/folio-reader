import fs from 'node:fs';
import path from 'node:path';
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguagePreference } from '@/i18n';
import { createWakeLockController } from '@/reader/wakeLock';
import {
  applyRemoteSyncedSettings,
  deleteCustomAsset,
  importCustomBackgroundFile,
  importCustomFontFile,
  listCustomAssets,
  loadDeviceSettings,
  loadReaderSettings,
  loadSyncedSettings,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveDeviceSettings,
  saveReaderSettings,
  subscribeSyncedSettingsDirty,
} from '@/storage';
import { applyReaderVisualTokens, THEME_PRESETS } from './themePresets';

describe('theme profiles, typography tokens, wake lock & custom assets', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    resetSettingsMemoryFallbackForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
    setLanguagePreference('auto');
  });

  it('persists independent Light (Sepia) and Dark (AMOLED) profiles separately', () => {
    const base = loadReaderSettings();
    saveReaderSettings({
      ...base,
      themeMode: 'auto',
      lightProfile: { ...THEME_PRESETS.sepia },
      darkProfile: { ...THEME_PRESETS.amoled },
      typography: {
        ...base.typography,
        maxWidthPx: 840,
        hyphenation: true,
        textAlign: 'justify',
        paragraphIndentEm: 2.0,
        body: { ...base.typography.body, sizePx: 21, bold: true },
        heading: { ...base.typography.heading, sizePx: 28, italic: true },
        statusAndNotes: { ...base.typography.statusAndNotes, sizePx: 14 },
      },
    });

    const loaded = loadReaderSettings();
    expect(loaded.lightProfile.presetId).toBe('sepia');
    expect(loaded.lightProfile.bgColor).toBe('#f6eedb');
    expect(loaded.darkProfile.presetId).toBe('amoled');
    expect(loaded.darkProfile.bgColor).toBe('#000000');
    expect(loaded.fontSize).toBe(21);
    expect(loaded.typography.body.bold).toBe(true);
    expect(loaded.typography.heading.italic).toBe(true);
    expect(loaded.typography.statusAndNotes.sizePx).toBe(14);
    expect(loaded.typography.maxWidthPx).toBe(840);
    expect(loaded.typography.hyphenation).toBe(true);
    expect(loaded.typography.textAlign).toBe('justify');

    // Apply dark AMOLED tokens and verify CSS custom properties
    applyReaderVisualTokens(loaded, 'dark', 'blob:bg-1');
    const st = document.documentElement.style;
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(st.getPropertyValue('--color-surface')).toBe('#000000');
    expect(st.getPropertyValue('--reader-max-width')).toBe('840px');
    expect(st.getPropertyValue('--reader-hyphens')).toBe('auto');
    expect(st.getPropertyValue('--reader-text-align')).toBe('justify');
    expect(st.getPropertyValue('--reader-font-size')).toBe('21px');
    expect(st.getPropertyValue('--reader-bg-image')).toContain('blob:bg-1');

    // Apply light Sepia tokens without disturbing darkProfile
    applyReaderVisualTokens(loaded, 'light', null);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(st.getPropertyValue('--color-surface')).toBe('#f6eedb');
    expect(st.getPropertyValue('--reader-bg-image')).toBe('none');
  });

  it('caps reading headings only on narrow screens without changing saved typography', () => {
    const settings = loadReaderSettings();
    settings.desktopHeadingSizePx = 48;
    settings.mobileHeadingSizePx = 32;
    settings.typography.body.sizePx = 18;
    applyReaderVisualTokens(settings, 'light');
    expect(document.documentElement.style.getPropertyValue('--reader-heading-size')).toBe('48px');
    expect(document.documentElement.style.getPropertyValue('--reader-mobile-heading-size')).toBe('23px');

    const css = fs.readFileSync(path.resolve(__dirname, 'app.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toMatch(/\.reader-prose\s*\{\s*--reader-heading-effective-size: var\(--reader-heading-size\);/);
    expect(css).toMatch(/@media \(width < 768px\)\s*\{\s*\.reader-prose\s*\{\s*--reader-heading-effective-size: min\(var\(--reader-mobile-heading-size\), calc\(var\(--reader-font-size\) \* 1\.3\)\);/);
    const sizes = [
      'calc(var(--reader-heading-effective-size) * 1.15)',
      'var(--reader-heading-effective-size)',
      'calc(var(--reader-heading-effective-size) * 0.9)',
    ];
    for (const [index, size] of sizes.entries()) {
      expect(css).toContain(`.reader-prose h${index + 1} {\n  font-size: ${size};`);
    }
  });

  it('migrates only the locally stored legacy size, then ignores legacy sizes from the cloud', () => {
    const synced = loadSyncedSettings();
    const legacy = { ...synced, typography: { ...synced.typography, heading: { ...synced.typography.heading, sizePx: 47 } } };
    const memory = new Map([
      ['folio-reader-settings-v1', JSON.stringify(legacy)],
      ['folio-reader-device-settings-v1', JSON.stringify({ desktopMaxWidthPx: 900 })],
    ]);
    const storage = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      get length() { return memory.size; },
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => { memory.set(key, value); },
      key: (index: number) => Array.from(memory.keys())[index] ?? null,
      removeItem: (key: string) => { memory.delete(key); },
      clear: () => memory.clear(),
    });
    const remote = { ...legacy, typography: { ...legacy.typography, heading: { ...legacy.typography.heading, sizePx: 30, italic: true } } };
    try {
      const updated = applyRemoteSyncedSettings(remote);
      expect(updated).toMatchObject({ desktopHeadingSizePx: 47, mobileHeadingSizePx: 22, desktopMaxWidthPx: 900 });
      expect(updated.typography.heading.italic).toBe(true);
      expect(loadSyncedSettings().typography.heading).not.toHaveProperty('sizePx');
      expect(loadDeviceSettings()).toMatchObject({ desktopHeadingSizePx: 47, mobileHeadingSizePx: 22 });
    } finally {
      storage.mockRestore();
      resetSettingsMemoryFallbackForTests();
    }
  });

  it('does not mark synced settings dirty when only local heading sizes change', () => {
    const changes: number[] = [];
    const unsubscribe = subscribeSyncedSettingsDirty((ts) => changes.push(ts));
    try {
      saveReaderSettings({ ...loadReaderSettings(), desktopHeadingSizePx: 35, mobileHeadingSizePx: 21 });
      expect(loadDeviceSettings()).toMatchObject({ desktopHeadingSizePx: 35, mobileHeadingSizePx: 21 });
      expect(changes).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('stores and removes custom fonts and background images in IndexedDB', async () => {
    const fontFile = new File([new Uint8Array([0, 1, 2, 3])], 'Literata-Regular.woff2', {
      type: 'font/woff2',
    });
    const bgFile = new File([new Uint8Array([137, 80, 78, 71])], 'paper.png', {
      type: 'image/png',
    });

    const savedFont = await importCustomFontFile(fontFile);
    const savedBg = await importCustomBackgroundFile(bgFile);
    expect(savedFont.name).toBe('Literata-Regular');
    expect(savedBg.kind).toBe('background');

    const fonts = await listCustomAssets('font');
    const bgs = await listCustomAssets('background');
    expect(fonts).toHaveLength(1);
    expect(bgs).toHaveLength(1);

    await expect(
      importCustomFontFile(new File(['bad'], 'notes.txt', { type: 'text/plain' }))
    ).rejects.toThrow();

    await deleteCustomAsset(savedFont.id);
    expect(await listCustomAssets('font')).toHaveLength(0);
  });

  it('handles Wake Lock gracefully when navigator.wakeLock is unavailable', async () => {
    const controller = createWakeLockController();
    await expect(controller.setEnabled(true)).resolves.toBeUndefined();
    await expect(controller.release()).resolves.toBeUndefined();
  });

  it('uses adaptive min(760px, 65vw) width by default and isolates DeviceLocalSettings from cloud sync', () => {
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    resetSettingsMemoryFallbackForTests();

    const defaults = loadReaderSettings();
    expect(defaults.desktopMaxWidthMode).toBe('auto');
    expect(defaults.cacheLimitPreset).toBe('auto');
    expect(defaults.extendedReadingArea).toBe(false);
    expect(defaults.showHeaderInFullscreen).toBe(false);
    expect(defaults.typography.body.lineHeight).toBe(1.3);
    expect(defaults.typography.paragraphSpacing).toBe(0.2);
    expect(defaults.typography.paragraphIndentEm).toBe(1.0);
    expect(defaults.typography.textAlign).toBe('justify');
    expect(defaults.marginHorizontalPx).toBe(12);

    applyReaderVisualTokens(defaults, 'light', null);
    expect(document.documentElement.style.getPropertyValue('--reader-max-width')).toBe(
      'min(760px, 65vw)'
    );
    expect(document.documentElement.style.getPropertyValue('--reader-line-height')).toBe('1.3');
    expect(document.documentElement.style.getPropertyValue('--reader-paragraph-spacing')).toBe('0.20em');
    expect(document.documentElement.style.getPropertyValue('--reader-indent')).toBe('1em');
    expect(document.documentElement.style.getPropertyValue('--reader-text-align')).toBe('justify');
    expect(document.documentElement.style.getPropertyValue('--reader-margin-x')).toBe('12px');
    expect(document.documentElement.style.getPropertyValue('--reader-safe-top')).toBe(
      'env(safe-area-inset-top, 0px)'
    );
    expect(document.documentElement.style.getPropertyValue('--reader-safe-bottom')).toBe(
      'env(safe-area-inset-bottom, 0px)'
    );
    expect(document.documentElement.style.getPropertyValue('--reader-safe-left')).toBe(
      'env(safe-area-inset-left, 0px)'
    );
    expect(document.documentElement.style.getPropertyValue('--reader-safe-right')).toBe(
      'env(safe-area-inset-right, 0px)'
    );
    expect(document.documentElement.dataset.extendedReadingArea).toBe('false');

    // Customize device-local settings separately.
    const baseDevice = loadDeviceSettings();
    saveDeviceSettings({
      ...baseDevice,
      desktopMaxWidthMode: 'custom',
      desktopMaxWidthPx: 920,
      cacheLimitPreset: '2gb',
      marginHorizontalPx: 32,
      marginVerticalPx: 0,
      wakeLock: true,
      extendedReadingArea: true,
    });
    expect(loadDeviceSettings().marginVerticalPx).toBe(0);

    // Verify synced settings object/storage does NOT contain device-local fields.
    const syncedObj = loadSyncedSettings() as unknown as Record<string, unknown>;
    expect(syncedObj).not.toHaveProperty('desktopMaxWidthPx');
    expect(syncedObj).not.toHaveProperty('cacheLimitPreset');
    expect(syncedObj).not.toHaveProperty('extendedReadingArea');
    if (typeof window.localStorage?.getItem === 'function') {
      const syncedRaw = JSON.parse(
        window.localStorage.getItem('folio-reader-settings-v1') ?? '{}'
      ) as Record<string, unknown>;
      expect(syncedRaw).not.toHaveProperty('desktopMaxWidthPx');
      expect(syncedRaw).not.toHaveProperty('cacheLimitPreset');
      expect(syncedRaw).not.toHaveProperty('extendedReadingArea');
    }

    // Simulate applying remote cloud settings.json (even with rogue extra fields):
    // synced theme/typography updates, while device-local settings stay untouched.
    const remotePayload = {
      themeMode: 'dark' as const,
      typography: {
        ...loadSyncedSettings().typography,
        paragraphSpacing: 0.45,
        textAlign: 'justify' as const,
      },
      desktopMaxWidthMode: 'auto',
      desktopMaxWidthPx: 600,
      cacheLimitPreset: '500mb',
      extendedReadingArea: false,
    };
    const merged = applyRemoteSyncedSettings(remotePayload);
    expect(merged.themeMode).toBe('dark');
    expect(merged.typography.paragraphSpacing).toBe(0.45);
    expect(merged.typography.textAlign).toBe('justify');
    expect(merged.desktopMaxWidthMode).toBe('custom');
    expect(merged.desktopMaxWidthPx).toBe(920);
    expect(merged.cacheLimitPreset).toBe('2gb');
    expect(merged.marginHorizontalPx).toBe(32);
    expect(merged.wakeLock).toBe(true);
    expect(merged.extendedReadingArea).toBe(true);

    applyReaderVisualTokens(merged, 'dark', null);
    expect(document.documentElement.style.getPropertyValue('--reader-max-width')).toBe('920px');
    expect(document.documentElement.style.getPropertyValue('--reader-paragraph-spacing')).toBe(
      '0.45em'
    );
    expect(document.documentElement.dataset.extendedReadingArea).toBe('true');
  });

  it('configures viewport-fit=cover and safe-area-inset protection across bottom bar, drawers, modals, and extended fullscreen CSS', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const appCss = fs.readFileSync(path.join(rootDir, 'src/styles/app.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(rootDir, 'src/styles/tokens.css'), 'utf8');

    expect(html).toContain('viewport-fit=cover');
    expect(tokensCss).toContain('--reader-safe-top: env(safe-area-inset-top, 0px);');
    expect(tokensCss).toContain('--reader-safe-bottom: env(safe-area-inset-bottom, 0px);');
    expect(tokensCss).toContain('--reader-safe-left: env(safe-area-inset-left, 0px);');
    expect(tokensCss).toContain('--reader-safe-right: env(safe-area-inset-right, 0px);');

    expect(appCss).toContain('calc(var(--bottom-bar-pad-y, 6px) + env(safe-area-inset-bottom, 0px))');
    expect(appCss).toContain('calc(var(--bottom-bar-pad-x, 12px) + env(safe-area-inset-left, 0px))');
    expect(appCss).toContain('calc(var(--bottom-bar-pad-x, 12px) + env(safe-area-inset-right, 0px))');
    expect(appCss).toContain('.reader-shell-fullscreen.reader-shell-extended');
    expect(appCss).toContain('--reader-safe-top: 0px;');
    expect(appCss).toContain('--reader-safe-bottom: 0px;');
    expect(appCss).toContain('.reader-drawer');
    expect(appCss).toContain('.modal-backdrop');
    expect(appCss).toContain('orphans: 1;');
    expect(appCss).toContain('widows: 1;');
    expect(appCss).toContain('white-space: normal;');
    expect(appCss).toContain('.toc-list-nested');

    // Mobile Settings outer-margin / edge vertical scroll regression check.
    expect(appCss).toContain('.app-shell:not(.app-shell-reader)');
    expect(appCss).toContain('.main-content:not(.main-content-reader)');
    expect(appCss).toContain('overflow-x: clip;');
    expect(appCss).toMatch(/\.settings-columns\s*\{[^}]*touch-action:\s*pan-y;/s);
    expect(appCss).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*\.main-content\s*\{[^}]*max-width:\s*100%;/);

    // Desktop labeled Bottom Control Bar buttons lock to a uniform fixed width and collapse cleanly to icon-only at <= 1220px.
    expect(appCss).toMatch(
      /\.bar-icon-btn:has\(\.bottom-bar-label\)\s*\{[^}]*width:\s*136px;[^}]*flex:\s*0 0 136px;[^}]*justify-content:\s*center;[^}]*white-space:\s*nowrap;/s
    );
    expect(appCss).toMatch(
      /@media\s*\(max-width:\s*1220px\)[\s\S]*\.bottom-bar-label\s*\{[^}]*display:\s*none;/
    );
  });
});
