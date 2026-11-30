import { useEffect, useState } from 'preact/hooks';
import { type LanguagePreference, useI18n } from './i18n';
import { getPlatform, type StorageEstimate } from './platform';
import { type AppRoute, navigateTo, parseHashRoute } from './router/hashRouter';
import { CacheManager } from './storage';
import { formatBytes } from './utils/formatBytes';

type ThemeMode = 'light' | 'dark' | 'auto';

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
  const [storageEstimate, setStorageEstimate] = useState<StorageEstimate>({
    usage: 0,
    quota: 0,
    persisted: false,
  });

  const refreshStorageEstimate = async () => {
    const est = await getPlatform().estimateStorage();
    setStorageEstimate(est);
  };

  useEffect(() => {
    void refreshStorageEstimate();
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHashRoute(window.location.hash));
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

  return (
    <div class="app-shell">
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

      {needRefresh && (
        <div class="pwa-banner" role="status">
          <span>{t('pwa.updateAvailable')}</span>
          <button type="button" class="nav-btn" onClick={onReloadPwa}>
            {t('pwa.reload')}
          </button>
        </div>
      )}

      {!needRefresh && offlineReady && !dismissOfflineBanner && (
        <div class="pwa-banner" role="status">
          <span>{t('pwa.offlineReady')}</span>
          <button type="button" class="nav-btn" onClick={() => setDismissOfflineBanner(true)}>
            {t('common.close')}
          </button>
        </div>
      )}

      <main class="main-content">
        {route.name === 'library' && (
          <section class="card" data-testid="library-view">
            <h1>{t('library.title')}</h1>
            <p>{t('app.tagline')}</p>
            <div class="storage-summary" data-testid="storage-quota">
              <strong>{t('library.storageQuota')}:</strong>{' '}
              <span>
                {t('library.storageEstimate', {
                  used: formatBytes(storageEstimate.usage),
                  quota: formatBytes(storageEstimate.quota),
                })}
              </span>{' '}
              <span class="muted">
                ({storageEstimate.persisted ? t('library.storagePersisted') : t('library.storageBestEffort')})
              </span>
              <button
                type="button"
                class="nav-btn"
                style={{ marginLeft: '8px' }}
                onClick={async () => {
                  const cache = new CacheManager();
                  await cache.clearUnpinned();
                  await refreshStorageEstimate();
                }}
              >
                {t('library.evictOld')}
              </button>
            </div>
            <p>{t('library.emptyCached')}</p>
          </section>
        )}

        {route.name === 'reader' && (
          <section class="card" data-testid="reader-view">
            <h1>{t('nav.reader')}</h1>
            <p>{t('reader.noBookSelected')}</p>
          </section>
        )}

        {route.name === 'settings' && (
          <section class="card" data-testid="settings-view">
            <h1>{t('nav.settings')}</h1>
            <p>
              {t('language.label')}: {t(`language.${preference}`)}
            </p>
            <p>
              {t('theme.label')}: {t(`theme.${themeMode}`)}
            </p>
          </section>
        )}
      </main>
    </div>
  );
}
