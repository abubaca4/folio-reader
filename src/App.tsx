import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/reader/ReaderView';
import { SettingsView } from './components/SettingsView';
import {
  getNextCycledLanguage,
  getRegisteredLocales,
  type LanguagePreference,
  type LocaleMeta,
  useI18n,
} from './i18n';
import {
  type AppRoute,
  formatHashRoute,
  navigateTo,
  parseHashRoute,
  resolveStartupRoute,
} from './router/hashRouter';
import {
  createBackgroundObjectUrl,
  listBooks,
  registerAllStoredCustomFonts,
  useReaderSettings,
} from './storage';
import { applyReaderVisualTokens, resolveEffectiveThemeMode } from './styles/themePresets';
import type { ThemeMode } from './types/reader';

const TOPBAR_TAB_ORDER: AppRoute['name'][] = ['library', 'reader', 'settings'];

export function resolveTopbarSwipeTab(
  currentTab: AppRoute['name'],
  dx: number,
  dy: number
): AppRoute['name'] | null {
  if (Math.abs(dx) < 50 || Math.abs(dx) <= Math.abs(dy) * 1.5) {
    return null;
  }
  const idx = TOPBAR_TAB_ORDER.indexOf(currentTab);
  if (idx < 0) return null;
  // Swiping left (dx < 0) moves to next tab; swiping right (dx > 0) moves to previous tab.
  const step = dx < 0 ? 1 : -1;
  const nextIdx = Math.max(0, Math.min(TOPBAR_TAB_ORDER.length - 1, idx + step));
  return nextIdx !== idx ? TOPBAR_TAB_ORDER[nextIdx]! : null;
}

function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as { standalone?: boolean }).standalone)
  );
}

function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'auto';
  return 'light';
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
  availableLocales?: readonly LocaleMeta[];
}

export function App({
  offlineReady = false,
  needRefresh = false,
  onReloadPwa,
  availableLocales,
}: AppProps) {
  const { t, preference, setPreference } = useI18n();
  const [settings, updateSettings] = useReaderSettings();
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : { name: 'library' }
  );
  const [dismissOfflineBanner, setDismissOfflineBanner] = useState(false);
  const [isReaderFullscreen, setIsReaderFullscreen] = useState(false);
  const [isMobileCollapsible, setIsMobileCollapsible] = useState(false);
  const [isDocumentScroll, setIsDocumentScroll] = useState(false);
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const appShellRef = useRef<HTMLDivElement>(null);
  const topbarRef = useRef<HTMLElement>(null);
  const langPickerRef = useRef<HTMLDivElement>(null);
  const topbarTouchRef = useRef<{ x: number; y: number } | null>(null);
  const routeRef = useRef(route.name);
  routeRef.current = route.name;
  const locales = availableLocales ?? getRegisteredLocales();
  const useLanguageMenu = locales.length > 2;
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );

  const handleFullscreenChange = useCallback((nextFullscreen: boolean) => {
    setIsReaderFullscreen(nextFullscreen);
    if (typeof document === 'undefined') return;
    if (nextFullscreen) {
      if (
        !isStandaloneDisplayMode() &&
        !document.fullscreenElement &&
        typeof document.documentElement?.requestFullscreen === 'function'
      ) {
        try {
          void Promise.resolve(document.documentElement.requestFullscreen()).catch(() => {});
        } catch {
          // Ignore fullscreen request errors on unsupported hosts.
        }
      }
    } else if (
      document.fullscreenElement &&
      typeof document.exitFullscreen === 'function'
    ) {
      try {
        void Promise.resolve(document.exitFullscreen()).catch(() => {});
      } catch {
        // Ignore fullscreen exit errors.
      }
    }
  }, []);

  useEffect(() => {
    void registerAllStoredCustomFonts();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;
    const initialHash = window.location.hash;
    if (initialHash.replace(/^#\/?/, '').trim()) return;
    void resolveStartupRoute(initialHash, async () => {
      const books = await listBooks();
      return books[0]?.pathHash;
    }).then((startupRoute) => {
      if (!active) return;
      if (window.location.hash.replace(/^#\/?/, '').trim()) return;
      setRoute(startupRoute);
      if (startupRoute.name === 'reader') {
        setIsReaderFullscreen(false);
        const targetHash = formatHashRoute(startupRoute);
        try {
          window.history.replaceState?.(null, '', targetHash);
        } catch {
          window.location.hash = targetHash;
        }
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        if (routeRef.current === 'reader') {
          setIsReaderFullscreen(true);
        }
      } else {
        setIsReaderFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const nextRoute = parseHashRoute(window.location.hash);
      setRoute(nextRoute);
      if (nextRoute.name !== 'reader') {
        handleFullscreenChange(false);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [handleFullscreenChange]);

  useEffect(() => {
    if (!langMenuOpen) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (langPickerRef.current && !langPickerRef.current.contains(e.target as Node)) {
        setLangMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLangMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [langMenuOpen]);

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
      setIsDocumentScroll(false);
      const shell = appShellRef.current;
      if (shell) {
        shell.classList.remove('mobile-chrome-hidden');
        shell.style.removeProperty('--mobile-action-top');
        shell.style.removeProperty('--mobile-compact-top');
        shell.style.removeProperty('--mobile-chrome-h');
        shell.style.removeProperty('--doc-chrome-h');
        shell.style.removeProperty('--doc-bottom-h');
        shell.style.removeProperty('--mobile-chrome-offset');
      }
    }
  }, [isReaderRoute]);

  const activeLocaleMeta = locales.find((l) => l.code === preference);
  const activeLangShortLabel =
    preference === 'auto'
      ? t('language.auto')
      : activeLocaleMeta?.shortCode ?? String(preference).toUpperCase();
  const activeLangFullName =
    preference === 'auto'
      ? t('language.auto')
      : activeLocaleMeta?.nativeName ?? String(preference).toUpperCase();

  const handleTopbarTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      topbarTouchRef.current = null;
      return;
    }
    const t0 = e.touches[0]!;
    topbarTouchRef.current = { x: t0.clientX, y: t0.clientY };
  };

  const handleTopbarTouchEnd = (e: TouchEvent) => {
    const start = topbarTouchRef.current;
    topbarTouchRef.current = null;
    if (!start || e.changedTouches.length !== 1) return;
    const t0 = e.changedTouches[0]!;
    const dx = t0.clientX - start.x;
    const dy = t0.clientY - start.y;
    const nextTab = resolveTopbarSwipeTab(route.name, dx, dy);
    if (nextTab) {
      navigateTo({ name: nextTab });
    }
  };

  return (
    <div
      ref={appShellRef}
      class={`app-shell ${isReaderRoute ? 'app-shell-reader' : ''} ${isReaderRoute && isDocumentScroll ? 'app-shell-document-scroll' : ''} ${isReaderRoute && isMobileCollapsible ? 'app-shell-collapsible' : ''}`}
    >
      {!hideAppChrome && (
        <header
          ref={topbarRef}
          class="topbar"
          onTouchStart={handleTopbarTouchStart}
          onTouchEnd={handleTopbarTouchEnd}
        >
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

          <div ref={langPickerRef} class="topbar-lang-picker">
            <button
              type="button"
              id="lang-select"
              data-testid="topbar-lang-btn"
              class="nav-btn topbar-switch-btn"
              aria-label={`${t('language.label')}: ${activeLangFullName}`}
              title={`${t('language.label')}: ${activeLangFullName}`}
              aria-haspopup={useLanguageMenu ? 'menu' : undefined}
              aria-expanded={useLanguageMenu ? langMenuOpen : undefined}
              onClick={(e) => {
                (e.currentTarget as HTMLButtonElement).blur();
                if (useLanguageMenu) {
                  setLangMenuOpen((v) => !v);
                } else {
                  setPreference(getNextCycledLanguage(preference, locales));
                }
              }}
            >
              <GlobeIcon />
              <span class="topbar-switch-label">{activeLangShortLabel}</span>
            </button>

            {useLanguageMenu && langMenuOpen && (
              <div class="topbar-lang-menu card" role="menu" data-testid="topbar-lang-menu">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={preference === 'auto'}
                  class={`topbar-lang-option ${preference === 'auto' ? 'topbar-lang-option-active' : ''}`}
                  data-testid="topbar-lang-option-auto"
                  onClick={() => {
                    setPreference('auto');
                    setLangMenuOpen(false);
                  }}
                >
                  {t('language.auto')}
                </button>
                {locales.map((loc) => (
                  <button
                    key={loc.code}
                    type="button"
                    role="menuitemradio"
                    aria-checked={preference === loc.code}
                    class={`topbar-lang-option ${preference === loc.code ? 'topbar-lang-option-active' : ''}`}
                    data-testid={`topbar-lang-option-${loc.code}`}
                    onClick={() => {
                      setPreference(loc.code as LanguagePreference);
                      setLangMenuOpen(false);
                    }}
                  >
                    {loc.nativeName}
                  </button>
                ))}
              </div>
            )}
          </div>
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
            onFullscreenChange={handleFullscreenChange}
            appShellRef={appShellRef}
            topbarRef={topbarRef}
            onMobileCollapsibleChange={setIsMobileCollapsible}
            onDocumentScrollChange={setIsDocumentScroll}
          />
        )}

        {route.name === 'settings' && <SettingsView />}
      </main>
    </div>
  );
}
