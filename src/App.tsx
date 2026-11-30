import { useEffect, useRef, useState } from 'preact/hooks';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/reader/ReaderView';
import { SettingsView } from './components/SettingsView';
import { type LanguagePreference, useI18n } from './i18n';
import { type AppRoute, navigateTo, parseHashRoute } from './router/hashRouter';
import {
  createBackgroundObjectUrl,
  registerAllStoredCustomFonts,
  useReaderSettings,
} from './storage';
import { applyReaderVisualTokens, resolveEffectiveThemeMode } from './styles/themePresets';
import type { ThemeMode } from './types/reader';

function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'auto';
  return 'light';
}

export interface AppProps {
  offlineReady?: boolean;
  needRefresh?: boolean;
  onReloadPwa?: () => void;
}

export function App({ offlineReady = false, needRefresh = false, onReloadPwa }: AppProps) {
  const { t, preference, setPreference } = useI18n();
  const [settings, updateSettings] = useReaderSettings();
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : { name: 'library' }
  );
  const [dismissOfflineBanner, setDismissOfflineBanner] = useState(false);
  const [isReaderFullscreen, setIsReaderFullscreen] = useState(false);
  const [isMobileCollapsible, setIsMobileCollapsible] = useState(false);
  const appShellRef = useRef<HTMLDivElement>(null);
  const topbarRef = useRef<HTMLElement>(null);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );

  useEffect(() => {
    void registerAllStoredCustomFonts();
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const nextRoute = parseHashRoute(window.location.hash);
      setRoute(nextRoute);
      if (nextRoute.name !== 'reader') {
        setIsReaderFullscreen(false);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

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

  const activeProfile =
    resolvedTheme === 'dark' ? settings.darkProfile : settings.lightProfile;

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
  }, [settings, resolvedTheme, activeProfile.backgroundAssetId]);

  const isReaderRoute = route.name === 'reader';
  const hideAppChrome = isReaderRoute && isReaderFullscreen;

  useEffect(() => {
    if (!isReaderRoute) {
      setIsMobileCollapsible(false);
      const shell = appShellRef.current;
      if (shell) {
        shell.classList.remove('mobile-chrome-hidden');
        shell.style.removeProperty('--mobile-action-top');
        shell.style.removeProperty('--mobile-compact-top');
        shell.style.removeProperty('--mobile-chrome-h');
        shell.style.removeProperty('--mobile-chrome-offset');
      }
    }
  }, [isReaderRoute]);

  return (
    <div
      ref={appShellRef}
      class={`app-shell ${isReaderRoute ? 'app-shell-reader' : ''} ${isReaderRoute && isMobileCollapsible ? 'app-shell-collapsible' : ''}`}
    >
      {!hideAppChrome && (
        <header ref={topbarRef} class="topbar">
        <div class="topbar-brand">
          <img src="./icons/icon-192.svg" alt="" width={24} height={24} />
          <span>{t('app.name')}</span>
        </div>

        <nav class="topbar-nav" aria-label={t('app.name')}>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'library' ? 'page' : undefined}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              navigateTo({ name: 'library' });
            }}
          >
            {t('nav.library')}
          </button>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'reader' ? 'page' : undefined}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              navigateTo({ name: 'reader' });
            }}
          >
            {t('nav.reader')}
          </button>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'settings' ? 'page' : undefined}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              navigateTo({ name: 'settings' });
            }}
          >
            {t('nav.settings')}
          </button>
        </nav>

        <div class="topbar-controls">
          <label class="sr-only" for="theme-select">
            {t('theme.label')}
          </label>
          <select
            id="theme-select"
            class="select-control"
            value={settings.themeMode}
            onChange={(e) => {
              const el = e.currentTarget as HTMLSelectElement;
              el.blur();
              updateSettings((prev) => ({
                ...prev,
                themeMode: el.value as ThemeMode,
              }));
            }}
            aria-label={t('theme.label')}
          >
            <option value="auto">{t('theme.auto')}</option>
            <option value="light">{t('theme.light')}</option>
            <option value="dark">{t('theme.dark')}</option>
          </select>

          <label class="sr-only" for="lang-select">
            {t('language.label')}
          </label>
          <select
            id="lang-select"
            class="select-control"
            value={preference}
            onChange={(e) => {
              const el = e.currentTarget as HTMLSelectElement;
              el.blur();
              setPreference(el.value as LanguagePreference);
            }}
            aria-label={t('language.label')}
          >
            <option value="auto">{t('language.auto')}</option>
            <option value="en">{t('language.en')}</option>
            <option value="ru">{t('language.ru')}</option>
          </select>
        </div>
      </header>
      )}

      {!hideAppChrome && needRefresh && (
        <div class="pwa-banner" role="status">
          <span>{t('pwa.updateAvailable')}</span>
          <button type="button" class="nav-btn" onClick={onReloadPwa}>
            {t('pwa.reload')}
          </button>
        </div>
      )}

      {!hideAppChrome && !needRefresh && offlineReady && !dismissOfflineBanner && (
        <div class="pwa-banner" role="status">
          <span>{t('pwa.offlineReady')}</span>
          <button type="button" class="nav-btn" onClick={() => setDismissOfflineBanner(true)}>
            {t('common.close')}
          </button>
        </div>
      )}

      <main class={`main-content ${isReaderRoute ? 'main-content-reader' : ''} ${hideAppChrome ? 'main-content-fullscreen' : ''}`}>
        {route.name === 'library' && <LibraryView />}

        {route.name === 'reader' && (
          <ReaderView
            pathHash={route.pathHash}
            themeMode={settings.themeMode}
            onCycleTheme={() =>
              updateSettings((prev) => ({
                ...prev,
                themeMode: nextThemeMode(prev.themeMode),
              }))
            }
            isFullscreen={isReaderFullscreen}
            onFullscreenChange={setIsReaderFullscreen}
            appShellRef={appShellRef}
            topbarRef={topbarRef}
            onMobileCollapsibleChange={setIsMobileCollapsible}
          />
        )}

        {route.name === 'settings' && <SettingsView />}
      </main>
    </div>
  );
}
