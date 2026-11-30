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

function nextLanguagePreference(current: LanguagePreference): LanguagePreference {
  if (current === 'auto') return 'en';
  if (current === 'en') return 'ru';
  return 'auto';
}

function ThemeModeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === 'light') {
    return (
      <svg
        class="topbar-switch-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
      </svg>
    );
  }
  if (mode === 'dark') {
    return (
      <svg
        class="topbar-switch-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
      </svg>
    );
  }
  return (
    <svg
      class="topbar-switch-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg
      class="topbar-switch-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <ellipse cx="12" cy="12" rx="4" ry="9" />
      <path d="M3 12h18" />
    </svg>
  );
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
          <button
            type="button"
            id="theme-select"
            data-testid="topbar-theme-btn"
            class="nav-btn topbar-switch-btn"
            aria-label={`${t('theme.label')}: ${t(`theme.${settings.themeMode}`)}`}
            title={`${t('theme.label')}: ${t(`theme.${settings.themeMode}`)}`}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              updateSettings((prev) => ({
                ...prev,
                themeMode: nextThemeMode(prev.themeMode),
              }));
            }}
          >
            <ThemeModeIcon mode={settings.themeMode} />
            <span class="topbar-switch-label">{t(`theme.${settings.themeMode}`)}</span>
          </button>

          <button
            type="button"
            id="lang-select"
            data-testid="topbar-lang-btn"
            class="nav-btn topbar-switch-btn"
            aria-label={`${t('language.label')}: ${t(`language.${preference}`)}`}
            title={`${t('language.label')}: ${t(`language.${preference}`)}`}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              setPreference(nextLanguagePreference(preference));
            }}
          >
            <GlobeIcon />
            <span class="topbar-switch-label">
              {preference === 'auto' ? t('language.auto') : preference === 'en' ? 'EN' : 'RU'}
            </span>
          </button>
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
