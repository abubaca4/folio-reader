import fs from 'node:fs';
import path from 'node:path';
import 'fake-indexeddb/auto';
import { deleteTestDatabases } from '@/storage/tests/database';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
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
  recordMetadataCatalogSourceFlag,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveDeviceSettings,
  saveReaderSettings,
  subscribeSyncedSettingsDirty,
  unregisterFontAssetFromBrowser,
} from '@/storage';
import { applyReaderVisualTokens, resolveReaderFontSizes, THEME_PRESETS } from './themePresets';

describe('theme profiles, typography tokens, wake lock & custom assets', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    resetSettingsMemoryFallbackForTests();
    await deleteTestDatabases();
    await setLanguagePreference('auto');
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
    expect(loaded).toMatchObject({
      mobileBodySizePx: 18,
      desktopBodySizePx: 21,
      mobileHeadingSizePx: 22,
      desktopHeadingSizePx: 28,
      mobileStatusSizePx: 12,
      desktopStatusSizePx: 14,
    });
    expect(loaded.fontSize).toBe(21);
    expect(loaded.typography.body.bold).toBe(true);
    expect(loaded.typography.heading.italic).toBe(true);
    expect(loaded.typography.statusAndNotes.sizePx).toBe(14);
    expect(loaded.typography.maxWidthPx).toBe(840);
    expect(loaded.typography.hyphenation).toBe(true);
    expect(loaded.typography.textAlign).toBe('justify');

    // Apply dark AMOLED tokens and verify CSS custom properties
    applyReaderVisualTokens(loaded, 'dark', 'blob:bg-1', 1280);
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

  it('resolves all typography limits from the active viewport without rewriting the profiles', () => {
    const profiles = {
      mobileBodySizePx: 36,
      desktopBodySizePx: 56,
      mobileHeadingSizePx: 40,
      desktopHeadingSizePx: 64,
      mobileStatusSizePx: 26,
      desktopStatusSizePx: 32,
    };
    const settings = { ...loadReaderSettings(), ...profiles };

    const mobileLimits = [
      [220, 24, 31, 18],
      [320, 29, 37, 22],
      [767, 36, 40, 26],
    ] as const;
    for (const [width, body, heading, status] of mobileLimits) {
      expect(resolveReaderFontSizes(settings, width)).toEqual({
        body: { key: 'mobileBodySizePx', min: 12, max: body, size: body },
        heading: { key: 'mobileHeadingSizePx', min: 14, max: heading, size: heading },
        status: { key: 'mobileStatusSizePx', min: 10, max: status, size: status },
      });
    }
    expect(resolveReaderFontSizes(settings, 768)).toEqual({
      body: { key: 'desktopBodySizePx', min: 12, max: 56, size: 56 },
      heading: { key: 'desktopHeadingSizePx', min: 14, max: 64, size: 64 },
      status: { key: 'desktopStatusSizePx', min: 10, max: 32, size: 32 },
    });
    const small = resolveReaderFontSizes({ ...settings, mobileBodySizePx: 12 }, 390);
    expect(small.body.size).toBe(12);
    expect(small.heading).toMatchObject({ max: 15, size: 15 });
    expect(settings).toMatchObject(profiles);
  });

  it('applies the resolved pixel sizes through the generic reader tokens on both profiles', () => {
    const settings = {
      ...loadReaderSettings(),
      mobileBodySizePx: 36,
      desktopBodySizePx: 44,
      mobileHeadingSizePx: 40,
      desktopHeadingSizePx: 51,
      mobileStatusSizePx: 26,
      desktopStatusSizePx: 29,
    };
    const style = document.documentElement.style;
    const sizes = () =>
      ['font', 'heading', 'status'].map((group) =>
        style.getPropertyValue(`--reader-${group}-size`)
      );
    applyReaderVisualTokens(settings, 'light', null, 320);
    expect(sizes()).toEqual(['29px', '37px', '22px']);
    applyReaderVisualTokens(settings, 'light', null, 768);
    expect(sizes()).toEqual(['44px', '51px', '29px']);

    const css = ['app.css', 'tokens.css']
      .map((file) => fs.readFileSync(path.resolve(__dirname, file), 'utf8'))
      .join('\n');
    expect(css).not.toMatch(
      /\b(?:clamp|min|max)\([^;{}]*var\(--reader-(?:font|heading|status|mobile-heading)-size\)/
    );
  });

  it.each([
    {
      scenario: 'legacy scalar body size and desktop-only heading migration',
      legacyBodySize: undefined,
      localHeadings: {},
      headingSizes: { mobileHeadingSizePx: 22, desktopHeadingSizePx: 47 },
    },
    {
      scenario: 'nested body size and existing heading profiles',
      legacyBodySize: 24,
      localHeadings: { mobileHeadingSizePx: 24, desktopHeadingSizePx: 43 },
      headingSizes: { mobileHeadingSizePx: 24, desktopHeadingSizePx: 43 },
    },
  ])(
    'migrates local body and notes sizes: $scenario',
    ({ legacyBodySize, localHeadings, headingSizes }) => {
      const synced = loadSyncedSettings();
      const legacy = {
        ...synced,
        fontSize: 24,
        typography: {
          ...synced.typography,
          body: { ...synced.typography.body, sizePx: legacyBodySize, lineHeight: 1.3 },
          heading: { ...synced.typography.heading, sizePx: 47, italic: false },
          statusAndNotes: { ...synced.typography.statusAndNotes, sizePx: 16, italic: false },
        },
      };
      const memory = new Map([
        ['folio-reader-settings-v1', JSON.stringify(legacy)],
        [
          'folio-reader-device-settings-v1',
          JSON.stringify({ ...localHeadings, desktopMaxWidthPx: 900 }),
        ],
      ]);
      const storage = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
        get length() {
          return memory.size;
        },
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => {
          memory.set(key, value);
        },
        key: (index: number) => Array.from(memory.keys())[index] ?? null,
        removeItem: (key: string) => {
          memory.delete(key);
        },
        clear: () => memory.clear(),
      });
      const remote = {
        ...legacy,
        fontSize: 34,
        typography: {
          ...legacy.typography,
          body: { ...legacy.typography.body, sizePx: 34, lineHeight: 1.6 },
          heading: { ...legacy.typography.heading, sizePx: 30, italic: true },
          statusAndNotes: { ...legacy.typography.statusAndNotes, sizePx: 21, italic: true },
        },
      };
      const localSizes = {
        mobileBodySizePx: 24,
        desktopBodySizePx: 24,
        ...headingSizes,
        mobileStatusSizePx: 16,
        desktopStatusSizePx: 16,
      };
      try {
        const updated = applyRemoteSyncedSettings(remote);
        expect(updated).toMatchObject({ ...localSizes, desktopMaxWidthPx: 900 });
        expect(updated.typography.body.lineHeight).toBe(1.6);
        expect(updated.typography.heading.italic).toBe(true);
        expect(updated.typography.statusAndNotes.italic).toBe(true);
        expect(loadDeviceSettings()).toMatchObject({ ...localSizes, desktopMaxWidthPx: 900 });
        const syncedAfterPull = loadSyncedSettings();
        expect(syncedAfterPull).not.toHaveProperty('fontSize');
        for (const group of ['body', 'heading', 'statusAndNotes'] as const) {
          expect(syncedAfterPull.typography[group]).not.toHaveProperty('sizePx');
        }
      } finally {
        storage.mockRestore();
        resetSettingsMemoryFallbackForTests();
      }
    }
  );

  it('does not mark synced settings dirty when only local font sizes change', () => {
    const profiles = {
      mobileBodySizePx: 20,
      desktopBodySizePx: 41,
      mobileHeadingSizePx: 21,
      desktopHeadingSizePx: 35,
      mobileStatusSizePx: 17,
      desktopStatusSizePx: 27,
    };
    const changes: number[] = [];
    const unsubscribe = subscribeSyncedSettingsDirty((ts) => changes.push(ts));
    try {
      saveReaderSettings({ ...loadReaderSettings(), ...profiles });
      expect(loadDeviceSettings()).toMatchObject(profiles);
      expect(changes).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('registers all four package faces as one asset and rejects incomplete families', async () => {
    const makePackage = async (names: string[]) => {
      const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
      for (const [index, name] of names.entries()) {
        await zip.add(`${name}.ttf`, new Uint8ArrayReader(Uint8Array.of(index + 1)), { level: 0 });
      }
      return new File([new Uint8Array(await zip.close())], 'Inglobal Family.font.zip');
    };
    class TestFace {
      constructor(
        readonly family: string,
        readonly data: ArrayBuffer,
        readonly descriptors?: FontFaceDescriptors
      ) {}
      async load() {
        return this;
      }
    }
    const added = new Set<TestFace>();
    vi.stubGlobal('FontFace', TestFace);
    const previousFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: added });
    try {
      await expect(importCustomFontFile(await makePackage(['regular', 'italic']))).rejects.toThrow(
        'Expected regular'
      );
      expect(await listCustomAssets('font')).toEqual([]);
      const asset = await importCustomFontFile(
        await makePackage(['regular', 'bold', 'italic', 'bold-italic'])
      );
      expect((await listCustomAssets('font')).map((font) => font.name)).toEqual([
        'Inglobal Family',
      ]);
      expect(
        [...added].map(({ family, data, descriptors }) => [
          family,
          new Uint8Array(data)[0],
          descriptors,
        ])
      ).toEqual([
        ['Inglobal Family', 1, { weight: '400', style: 'normal', display: 'swap' }],
        ['Inglobal Family', 2, { weight: '700', style: 'normal', display: 'swap' }],
        ['Inglobal Family', 3, { weight: '400', style: 'italic', display: 'swap' }],
        ['Inglobal Family', 4, { weight: '700', style: 'italic', display: 'swap' }],
      ]);
      unregisterFontAssetFromBrowser(asset.id);
      expect(added.size).toBe(0);
    } finally {
      if (previousFonts) Object.defineProperty(document, 'fonts', previousFonts);
      else Reflect.deleteProperty(document, 'fonts');
      vi.unstubAllGlobals();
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
    ).rejects.toThrow('Unsupported font file: notes.txt');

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
    expect(defaults).toMatchObject({
      mobileBodySizePx: 18,
      desktopBodySizePx: 18,
      mobileStatusSizePx: 12,
      desktopStatusSizePx: 12,
    });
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
    expect(document.documentElement.style.getPropertyValue('--reader-paragraph-spacing')).toBe(
      '0.20em'
    );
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

  it('merges metadata catalog flags per source by timestamp', () => {
    recordMetadataCatalogSourceFlag('webdav-books-key', true, 2000);
    // A strictly older local record must not overwrite the newer flag.
    recordMetadataCatalogSourceFlag('webdav-books-key', false, 1000);
    expect(loadSyncedSettings().metadataCatalogSources).toEqual({
      'webdav-books-key': { enabled: true, updatedAt: 2000 },
    });

    // Remote older flag loses per-source; a new remote source merges in;
    // malformed entries are dropped by sanitization.
    const merged = applyRemoteSyncedSettings({
      metadataCatalogSources: {
        'webdav-books-key': { enabled: false, updatedAt: 1500 },
        'dropbox-key': { enabled: true, updatedAt: 500 },
        'bad-entry': { enabled: 'yes', updatedAt: 999 } as never,
      },
    });
    expect(merged.metadataCatalogSources).toEqual({
      'webdav-books-key': { enabled: true, updatedAt: 2000 },
      'dropbox-key': { enabled: true, updatedAt: 500 },
    });

    // A newer remote disable wins.
    const merged2 = applyRemoteSyncedSettings({
      metadataCatalogSources: {
        'webdav-books-key': { enabled: false, updatedAt: 3000 },
      },
    });
    expect(merged2.metadataCatalogSources?.['webdav-books-key']).toEqual({
      enabled: false,
      updatedAt: 3000,
    });
  });

  it('top-aligns Recent progress beside the mobile menu even without a cache badge', () => {
    const css = fs.readFileSync(path.join(__dirname, 'app.css'), 'utf8');
    const mobile = css.split('@media (max-width: 767px) {')[1]?.split('@media')[0];
    expect(mobile).toMatch(
      /\.recent-book-row \.book-row-status-meta\s*\{[^}]*align-self:\s*start;/
    );
    expect(mobile).toMatch(
      /\.recent-book-source\s*\{[^}]*display:\s*flex;[^}]*flex-basis:\s*100%;/
    );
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

    expect(appCss).toContain(
      'calc(var(--bottom-bar-pad-y, 6px) + env(safe-area-inset-bottom, 0px))'
    );
    expect(appCss).toContain(
      'calc(var(--bottom-bar-pad-x, 12px) + env(safe-area-inset-left, 0px))'
    );
    expect(appCss).toContain(
      'calc(var(--bottom-bar-pad-x, 12px) + env(safe-area-inset-right, 0px))'
    );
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
    expect(appCss).toMatch(
      /@media\s*\(max-width:\s*767px\)[\s\S]*\.main-content\s*\{[^}]*max-width:\s*100%;/
    );

    // Justified prose must not stretch spaces inside a link (a space in the
    // displayed URL text would otherwise expand across the whole line).
    expect(appCss).toMatch(/\.reader-prose a\s*\{[^}]*text-justify:\s*none;/s);

    // Desktop labeled Bottom Control Bar buttons lock to a uniform fixed width and collapse cleanly to icon-only at <= 1220px.
    expect(appCss).toMatch(
      /\.bar-icon-btn:has\(\.bottom-bar-label\)\s*\{[^}]*width:\s*136px;[^}]*flex:\s*0 0 136px;[^}]*justify-content:\s*center;[^}]*white-space:\s*nowrap;/s
    );
    expect(appCss).toMatch(
      /@media\s*\(max-width:\s*1220px\)[\s\S]*\.bottom-bar-label\s*\{[^}]*display:\s*none;/
    );
  });
});
