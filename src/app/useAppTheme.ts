import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import {
  createBackgroundObjectUrl,
  registerAllStoredCustomFonts,
  subscribeCustomAssetsChanged,
} from '@/storage';
import {
  applyReaderFontSizeTokens,
  applyReaderVisualTokens,
  resolveEffectiveThemeMode,
} from '@/styles/themePresets';
import { subscribeSyncUpdated } from '@/sync';
import type { ReaderSettings, ThemeMode } from '@/types/reader';

export function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'auto';
  return 'light';
}

export function useCustomAssetRevision() {
  const [customAssetsRev, setCustomAssetsRev] = useState(0);
  useEffect(() => {
    void registerAllStoredCustomFonts();
  }, [customAssetsRev]);

  useEffect(() => {
    const unsubAssets = subscribeCustomAssetsChanged(() => {
      setCustomAssetsRev((v) => v + 1);
    });
    const unsubSync = subscribeSyncUpdated(() => {
      setCustomAssetsRev((v) => v + 1);
    });
    return () => {
      unsubAssets();
      unsubSync();
    };
  }, []);
  return customAssetsRev;
}

export function useAppTheme(settings: ReaderSettings, customAssetsRev: number) {
  const [systemDark, setSystemDark] = useState<boolean>(
    () =>
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemDark(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    settings.themeMode === 'auto'
      ? systemDark
        ? 'dark'
        : 'light'
      : resolveEffectiveThemeMode(settings.themeMode);

  const activeProfile = resolvedTheme === 'dark' ? settings.darkProfile : settings.lightProfile;

  useLayoutEffect(() => {
    const applySizes = () => applyReaderFontSizeTokens(settings);
    applySizes();
    window.addEventListener('resize', applySizes);
    return () => window.removeEventListener('resize', applySizes);
  }, [settings]);

  useEffect(() => {
    let active = true;
    let createdBgUrl: string | null = null;

    if (!activeProfile.backgroundAssetId) {
      applyReaderVisualTokens(settings, resolvedTheme, null);
      return;
    }

    // Apply colors/typography immediately while background texture blob resolves.
    applyReaderVisualTokens(settings, resolvedTheme, null);
    void createBackgroundObjectUrl(activeProfile.backgroundAssetId).then((url) => {
      if (!active) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      createdBgUrl = url;
      applyReaderVisualTokens(settings, resolvedTheme, url);
    });

    return () => {
      active = false;
      if (createdBgUrl) {
        URL.revokeObjectURL(createdBgUrl);
      }
    };
  }, [settings, resolvedTheme, activeProfile.backgroundAssetId, customAssetsRev]);
}
