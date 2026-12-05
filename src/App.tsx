import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  GlobeIcon,
  LibraryIcon,
  MenuIcon,
  ReadingModeIcon,
  SettingsIcon,
  ThemeModeIcon,
} from './components/icons';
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
import { useOverlayBackHandler } from './router/overlayHistory';
import {
  createBackgroundObjectUrl,
  getConnectionStore,
  listBooks,
  registerAllStoredCustomFonts,
  useReaderSettings,
} from './storage';
import { applyReaderVisualTokens, resolveEffectiveThemeMode } from './styles/themePresets';
import { configureCloudSyncEngine } from './sync';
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
  const [hasCachedBook, setHasCachedBook] = useState(false);
  const [libraryMenuSeq, setLibraryMenuSeq] = useState(0);
  const appShellRef = useRef<HTMLDivElement>(null);
  const langPickerRef = useRef<HTMLDivElement>(null);
  const topbarTouchRef = useRef<{ x: number; y: number } | null>(null);
  const routeRef = useRef(route.name);
  routeRef.current = route.name;
  const locales = availableLocales ?? getRegisteredLocales();
  const useLanguageMenu = locales.length > 2;
  useOverlayBackHandler(useLanguageMenu && langMenuOpen, () => setLangMenuOpen(false));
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
    let active = true;
    void listBooks()
      .then((books) => {
        if (active) setHasCachedBook(books.length > 0);
      })
      .catch(() => {
        if (active) setHasCachedBook(false);
      });
    return () => {
      active = false;
    };
  }, [route.name]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;

    const store = getConnectionStore();
    const engine = configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getBookSourceProvider: (sourceId) => store.getBookSourceProvider(sourceId),
    });
    const stopLifecycle = engine.startLifecycleListeners();

    void (async () => {
      await store.waitForHydration();
      if (!active) return;

      // Handle OAuth 2.0 PKCE redirect callback (`?code=...&state=...`) cleanly before hash routing.
      const oauthOutcome = await store.completeOAuthRedirectCallback();
      if (!active) return;

      if (oauthOutcome.handled && !oauthOutcome.error) {
        void engine.syncNow({ forcePull: true, fullPush: true });
      } else if (store.getActiveSyncProvider()) {
        void engine.syncIfStale(20_000);
      } else {
        void engine.flushIfDirty();
      }

      const initialHash = window.location.hash;
      if (initialHash.replace(/^#\/?/, '').trim()) return;

      const startupRoute = await resolveStartupRoute(initialHash, async () => {
        const books = await listBooks();
        return books[0]?.pathHash;
      });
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
    })();

    return () => {
      active = false;
      stopLifecycle();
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
  // Top app bar is shown only on Library & Settings; Reader uses the unified bottom bar & drawer.
  const hideAppChrome = isReaderRoute;

  useEffect(() => {
    if (!isReaderRoute) {
      setIsMobileCollapsible(false);
      setIsDocumentScroll(false);
      const shell = appShellRef.current;
      if (shell) {
        shell.classList.remove('mobile-chrome-hidden');
        shell.style.removeProperty('--doc-chrome-h');
        shell.style.removeProperty('--doc-bottom-h');
        shell.style.removeProperty('--mobile-bottom-h');
        shell.style.removeProperty('--mobile-bottom-offset');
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

      <main class={`main-content ${isReaderRoute ? 'main-content-reader' : ''} ${isReaderRoute && isReaderFullscreen ? 'main-content-fullscreen' : ''} ${isReaderRoute && isReaderFullscreen && settings.extendedReadingArea ? 'main-content-extended' : ''}`}>
        {route.name === 'library' && (
          <LibraryView openMenuSeq={libraryMenuSeq} hasBottomMenuButton />
        )}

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
            onMobileCollapsibleChange={setIsMobileCollapsible}
            onDocumentScrollChange={setIsDocumentScroll}
          />
        )}

        {route.name === 'settings' && <SettingsView />}
      </main>

      {!hideAppChrome && (
        <nav
          class="app-bottom-bar reader-bottom-bar"
          data-testid="app-bottom-bar"
          aria-label={t('app.name')}
          onTouchStart={handleTopbarTouchStart}
          onTouchEnd={handleTopbarTouchEnd}
        >
          <div class="reader-bottom-bar-left">
            {route.name === 'library' ? (
              <button
                type="button"
                class="nav-btn bar-icon-btn"
                data-testid="library-menu-btn"
                aria-label={t('reader.menu')}
                title={t('reader.menu')}
                onClick={(e) => {
                  (e.currentTarget as HTMLButtonElement).blur();
                  setLibraryMenuSeq((s) => s + 1);
                }}
              >
                <MenuIcon className="bar-icon" />
                <span class="bottom-bar-label">{t('reader.menu')}</span>
              </button>
            ) : (
              <button
                type="button"
                class="nav-btn bar-icon-btn"
                data-testid="bottom-nav-library"
                aria-label={t('nav.library')}
                title={t('nav.library')}
                onClick={(e) => {
                  (e.currentTarget as HTMLButtonElement).blur();
                  navigateTo({ name: 'library' });
                }}
              >
                <LibraryIcon className="bar-icon" />
                <span class="bottom-bar-label">{t('nav.library')}</span>
              </button>
            )}
            <button
              type="button"
              class="nav-btn bar-icon-btn"
              data-testid="bottom-nav-reader"
              disabled={!hasCachedBook}
              aria-label={t('nav.reader')}
              title={t('nav.reader')}
              onClick={(e) => {
                (e.currentTarget as HTMLButtonElement).blur();
                navigateTo({ name: 'reader' });
              }}
            >
              <ReadingModeIcon className="bar-icon" />
              <span class="bottom-bar-label">{t('nav.reader')}</span>
            </button>
            <button
              type="button"
              class="nav-btn bar-icon-btn"
              data-testid="bottom-nav-settings"
              aria-current={route.name === 'settings' ? 'page' : undefined}
              aria-label={t('nav.settings')}
              title={t('nav.settings')}
              onClick={(e) => {
                (e.currentTarget as HTMLButtonElement).blur();
                navigateTo({ name: 'settings' });
              }}
            >
              <SettingsIcon className="bar-icon" />
              <span class="bottom-bar-label">{t('nav.settings')}</span>
            </button>
          </div>

          <div class="reader-bottom-bar-right">
            <button
              type="button"
              id="theme-select"
              data-testid="topbar-theme-btn"
              class="nav-btn bar-icon-btn"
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
              <ThemeModeIcon mode={settings.themeMode} className="bar-icon" />
              <span class="bottom-bar-label">{t(`theme.${settings.themeMode}`)}</span>
            </button>

            <div ref={langPickerRef} class="topbar-lang-picker">
              <button
                type="button"
                id="lang-select"
                data-testid="topbar-lang-btn"
                class="nav-btn bar-icon-btn"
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
                <GlobeIcon className="bar-icon" />
                <span class="bottom-bar-label">{activeLangShortLabel}</span>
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
        </nav>
      )}
    </div>
  );
}
