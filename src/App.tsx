import { useEffect, useState } from 'preact/hooks';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/reader/ReaderView';
import { SettingsView } from './components/SettingsView';
import { type LanguagePreference, useI18n } from './i18n';
import { type AppRoute, navigateTo, parseHashRoute } from './router/hashRouter';

type ThemeMode = 'light' | 'dark' | 'auto';

function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'auto';
  return 'light';
}

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'auto') {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }
  return mode;
}

export interface AppProps {
  offlineReady?: boolean;
  needRefresh?: boolean;
  onReloadPwa?: () => void;
}

export function App({ offlineReady = false, needRefresh = false, onReloadPwa }: AppProps) {
  const { t, preference, setPreference } = useI18n();
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : { name: 'library' }
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>('auto');
  const [dismissOfflineBanner, setDismissOfflineBanner] = useState(false);
  const [isReaderFullscreen, setIsReaderFullscreen] = useState(false);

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
    const apply = () => {
      document.documentElement.dataset.theme = resolveTheme(themeMode);
    };
    apply();
    if (themeMode !== 'auto' || !window.matchMedia) {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [themeMode]);

  const isReaderRoute = route.name === 'reader';
  const hideAppChrome = isReaderRoute && isReaderFullscreen;

  return (
    <div class={`app-shell ${isReaderRoute ? 'app-shell-reader' : ''}`}>
      {!hideAppChrome && (
        <header class="topbar">
        <div class="topbar-brand">
          <img src="./icons/icon-192.svg" alt="" width={24} height={24} />
          <span>{t('app.name')}</span>
        </div>

        <nav class="topbar-nav" aria-label={t('app.name')}>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'library' ? 'page' : undefined}
            onClick={() => navigateTo({ name: 'library' })}
          >
            {t('nav.library')}
          </button>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'reader' ? 'page' : undefined}
            onClick={() => navigateTo({ name: 'reader' })}
          >
            {t('nav.reader')}
          </button>
          <button
            type="button"
            class="nav-btn"
            aria-current={route.name === 'settings' ? 'page' : undefined}
            onClick={() => navigateTo({ name: 'settings' })}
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
            value={themeMode}
            onChange={(e) => setThemeMode((e.target as HTMLSelectElement).value as ThemeMode)}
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
            onChange={(e) => setPreference((e.target as HTMLSelectElement).value as LanguagePreference)}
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
            themeMode={themeMode}
            onCycleTheme={() => setThemeMode((prev) => nextThemeMode(prev))}
            isFullscreen={isReaderFullscreen}
            onFullscreenChange={setIsReaderFullscreen}
          />
        )}

        {route.name === 'settings' && <SettingsView themeMode={themeMode} />}
      </main>
    </div>
  );
}
