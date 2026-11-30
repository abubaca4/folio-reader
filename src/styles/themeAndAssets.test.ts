import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguagePreference } from '@/i18n';
import { createWakeLockController } from '@/reader/wakeLock';
import {
  deleteCustomAsset,
  importCustomBackgroundFile,
  importCustomFontFile,
  listCustomAssets,
  loadReaderSettings,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveReaderSettings,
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
});
