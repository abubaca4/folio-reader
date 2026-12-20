import { useArchiveChoice } from './components/archive/useArchiveChoice';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  GlobeIcon,
  LibraryIcon,
  MenuIcon,
  ReadingModeIcon,
  SettingsIcon,
  ThemeModeIcon,
} from './components/icons';
import { lazyView } from './components/lazyView';
import {
  getNextCycledLanguage,
  getRegisteredLocales,
  type LanguagePreference,
  type LocaleMeta,
  useI18n,
} from './i18n';
import { importSingleLocalFile, linkImportedLocalBook } from './parsers/import/localFile';
import { loadSavedZipCodepage } from './parsers/import/zipCodepage';
import { importArchiveEntryFromOpfs } from './parsers/import/client';
import type { ZipBookEntry } from './parsers';
import {
  type AppRoute,
  formatHashRoute,
  navigateTo,
  parseHashRoute,
  resolveStartupRoute,
  setScrollRestorationForRoute,
} from './router/hashRouter';
import { useOverlayBackHandler } from './router/overlayHistory';
import {
  createBackgroundObjectUrl,
  getConnectionStore,
  listBooks,
  loadSyncedSettings,
  registerAllStoredCustomFonts,
  subscribeCustomAssetsChanged,
  useReaderSettings,
} from './storage';
import {
  applyReaderFontSizeTokens,
  applyReaderVisualTokens,
  resolveEffectiveThemeMode,
} from './styles/themePresets';
import { configureCloudSyncEngine, subscribeSyncUpdated } from './sync';
import type { ThemeMode } from './types/reader';

const LazyLibraryView = lazyView(
  () => import('./components/LibraryView').then((m) => m.LibraryView),
  () => (
    <div class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </div>
  )
);
const LazyReaderView = lazyView(
  () => import('./components/reader/ReaderView').then((m) => m.ReaderView),
  () => (
    <div class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </div>
  )
);
const LazySettingsView = lazyView(
  () => import('./components/SettingsView').then((m) => m.SettingsView),
  () => (
    <div class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </div>
  )
);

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
  needRefresh?: boolean;
  onReloadPwa?: () => void;
  availableLocales?: readonly LocaleMeta[];
}

export function App({ needRefresh = false, onReloadPwa, availableLocales }: AppProps) {
  const { t, preference, setPreference } = useI18n();
  const [settings, updateSettings] = useReaderSettings();
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : { name: 'library' }
  );
  const [isReaderFullscreen, setIsReaderFullscreen] = useState(false);
  const [isMobileCollapsible, setIsMobileCollapsible] = useState(false);
  const [isDocumentScroll, setIsDocumentScroll] = useState(false);
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [hasCachedBook, setHasCachedBook] = useState(false);
  const [customAssetsRev, setCustomAssetsRev] = useState(0);
  const [libraryMenuSeq, setLibraryMenuSeq] = useState(0);
  const [exitCloud, setExitCloud] = useState<(() => void) | null>(null);
  const handleCloudExitChange = useCallback((exit: (() => void) | null) => {
    setExitCloud(() => exit);
  }, []);
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);
  const [globalDropBusyLabel, setGlobalDropBusyLabel] = useState<string | null>(null);
  const [globalDropError, setGlobalDropError] = useState<string | null>(null);
  const [cloudConfigNotice, setCloudConfigNotice] = useState<string | null>(null);
  const [globalArchiveChoice, setGlobalArchiveChoice] = useArchiveChoice();
  const dragDepthRef = useRef(0);
  const appShellRef = useRef<HTMLDivElement>(null);
  const langPickerRef = useRef<HTMLDivElement>(null);
  const topbarTouchRef = useRef<{ x: number; y: number } | null>(null);
  const routeRef = useRef(route.name);
  routeRef.current = route.name;
  const locales = availableLocales ?? getRegisteredLocales();
  const useLanguageMenu = locales.length > 2;
  useOverlayBackHandler(useLanguageMenu && langMenuOpen, () => setLangMenuOpen(false));
  const [systemDark, setSystemDark] = useState<boolean>(
    () =>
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
    } else if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      try {
        void Promise.resolve(document.exitFullscreen()).catch(() => {});
      } catch {
        // Ignore fullscreen exit errors.
      }
    }
  }, []);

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

  useEffect(() => {
    let active = true;
    void listBooks()
      .then((books) => {
        if (active) setHasCachedBook(books.some((book) => !book.cachedWithoutReading));
      })
      .catch(() => {
        if (active) setHasCachedBook(false);
      });
    return () => {
      active = false;
    };
  }, [route.name]);

  const handleGlobalDropFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const zipCodepage = loadSavedZipCodepage();
      setGlobalDropError(null);
      let lastOpenedPathHash: string | null = null;
      for (const file of list) {
        try {
          const res = await importSingleLocalFile({
            file,
            zipCodepage,
            onProgress: (prog) => {
              setGlobalDropBusyLabel(
                t('library.parsingProgress', { name: file.name, percent: prog.percent })
              );
            },
          });
          if (res.kind === 'archive-directory') {
            setGlobalArchiveChoice(res.archive);
          } else {
            lastOpenedPathHash = res.metadata.pathHash;
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') continue;
          setGlobalDropError(
            t('library.parseError', {
              message: err instanceof Error ? err.message : String(err),
            })
          );
        } finally {
          setGlobalDropBusyLabel(null);
        }
      }
      if (lastOpenedPathHash) {
        setHasCachedBook(true);
        navigateTo({ name: 'reader', pathHash: lastOpenedPathHash });
      }
    },
    [t, setGlobalArchiveChoice]
  );

  const handlePickGlobalArchiveBook = async (entry: ZipBookEntry) => {
    if (!globalArchiveChoice) return;
    setGlobalDropError(null);
    const zipCodepage = loadSavedZipCodepage();
    try {
      const result = await importArchiveEntryFromOpfs({
        opfsKey: globalArchiveChoice.opfsKey,
        relativePath: globalArchiveChoice.archivePath,
        fileName: globalArchiveChoice.archiveName,
        zipCodepage,
        archiveEntryIndex: entry.entryIndex,
        onProgress: (prog) => {
          setGlobalDropBusyLabel(
            t('library.parsingProgress', { name: entry.fileName, percent: prog.percent })
          );
        },
      });
      setGlobalArchiveChoice(null);
      if (result.kind === 'book') {
        const linked = await linkImportedLocalBook(result.metadata);
        setHasCachedBook(true);
        navigateTo({ name: 'reader', pathHash: linked.pathHash });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setGlobalDropError(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setGlobalDropBusyLabel(null);
    }
  };

  const handleGlobalDropFilesRef = useRef(handleGlobalDropFiles);
  handleGlobalDropFilesRef.current = handleGlobalDropFiles;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const enabled = route.name === 'library' || route.name === 'reader';
    dragDepthRef.current = 0;
    setIsGlobalDragging(false);
    if (!enabled) return;

    const isFileDrag = (e: DragEvent) =>
      Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'));

    const isInsideWritableCloudDropzone = (e: DragEvent) =>
      e.target instanceof Element &&
      Boolean(e.target.closest('[data-cloud-writable-dropzone="true"]'));

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsGlobalDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
      if (dragDepthRef.current === 0) {
        dragDepthRef.current = 1;
        setIsGlobalDragging(true);
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!isFileDrag(e) && dragDepthRef.current === 0) return;
      if (isInsideWritableCloudDropzone(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsGlobalDragging(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      const files = e.dataTransfer?.files;
      if (!files?.length && !isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
      if (files?.length) {
        void handleGlobalDropFilesRef.current(files);
      }
    };

    const onBlur = () => {
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('blur', onBlur);
    };
  }, [route.name]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;

    const store = getConnectionStore();
    const engine = configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      getBookSourceProviders: () => store.getBookSourceProviders(),
      onSyncedSettingsApplied: (synced) =>
        store.applyMetadataCatalogFlags(synced.metadataCatalogSources),
    });
    const stopLifecycle = engine.startLifecycleListeners();

    void (async () => {
      await store.waitForHydration();
      if (!active) return;

      // Handle OAuth 2.0 PKCE redirects before restoring the initial route.
      const oauthOutcome = await store.completeOAuthRedirectCallback();
      if (!active) return;

      // Re-apply metadata-catalog enable flags already present in synced
      // settings (e.g. a connection created after the last settings pull).
      store.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
      if (!active) return;

      if (oauthOutcome.providerType === 'onedrive') {
        if (oauthOutcome.error) {
          const code = /^AADSTS\d+$/.test(oauthOutcome.error) ? ` (${oauthOutcome.error})` : '';
          setCloudConfigNotice(
            oauthOutcome.error === 'account_mismatch'
              ? t('library.onedriveAccountMismatch')
              : oauthOutcome.error === 'write_not_granted'
                ? t('library.onedriveWriteNotGranted')
                : t('library.onedriveLoginFailed', { code })
          );
        } else {
          setCloudConfigNotice(t('library.onedriveConnected'));
        }
        if (store.getActiveSyncProvider()) void engine.syncIfStale(20_000);
      } else if (
        oauthOutcome.providerType === 'dropbox' &&
        oauthOutcome.error === 'account_mismatch'
      ) {
        setCloudConfigNotice(t('library.dropboxAccountMismatch'));
      } else if (oauthOutcome.handled && !oauthOutcome.error) {
        if (oauthOutcome.appliedCloudConfigSubfolder) {
          setCloudConfigNotice(
            t('library.cloudConfigApplied', {
              folder: oauthOutcome.appliedCloudConfigSubfolder,
            })
          );
        }
        void engine.syncNow({ forcePull: true, fullPush: true });
      } else if (store.getActiveSyncProvider()) {
        void engine.syncIfStale(20_000);
      } else {
        void engine.flushIfDirty();
      }

      if (oauthOutcome.handled) {
        // replaceState cleans the callback URL without firing hashchange.
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
      const initialHash = window.location.hash;
      if (initialHash.replace(/^#\/?/, '').trim()) return;

      const startupRoute = await resolveStartupRoute(initialHash, async () => {
        const books = await listBooks();
        return books.find((book) => !book.cachedWithoutReading)?.pathHash;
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
        if (window.location.hash === targetHash) setScrollRestorationForRoute(startupRoute);
      }
    })();

    return () => {
      active = false;
      stopLifecycle();
    };
  }, [t]);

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

  useLayoutEffect(() => {
    const syncScrollRestoration = () =>
      setScrollRestorationForRoute(parseHashRoute(window.location.hash));
    const onHashChange = () => {
      const nextRoute = parseHashRoute(window.location.hash);
      setScrollRestorationForRoute(nextRoute);
      setRoute(nextRoute);
      if (nextRoute.name !== 'reader') {
        handleFullscreenChange(false);
      }
    };
    syncScrollRestoration();
    window.addEventListener('popstate', syncScrollRestoration);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', syncScrollRestoration);
      window.removeEventListener('hashchange', onHashChange);
    };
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
      : (activeLocaleMeta?.shortCode ?? String(preference).toUpperCase());
  const activeLangFullName =
    preference === 'auto'
      ? t('language.auto')
      : (activeLocaleMeta?.nativeName ?? String(preference).toUpperCase());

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

      <main
        class={`main-content ${isReaderRoute ? 'main-content-reader' : ''} ${isReaderRoute && isReaderFullscreen ? 'main-content-fullscreen' : ''} ${isReaderRoute && isReaderFullscreen && settings.extendedReadingArea ? 'main-content-extended' : ''}`}
      >
        {cloudConfigNotice && (
          <div class="pwa-banner" role="status" data-testid="cloud-config-toast">
            <span>{cloudConfigNotice}</span>
            <button type="button" class="nav-btn" onClick={() => setCloudConfigNotice(null)}>
              {t('common.close')}
            </button>
          </div>
        )}
        {globalDropError && (
          <div class="pwa-banner error-box" role="alert" data-testid="global-drop-error">
            <span>{globalDropError}</span>
            <button type="button" class="nav-btn" onClick={() => setGlobalDropError(null)}>
              {t('common.close')}
            </button>
          </div>
        )}

        {route.name === 'library' && (
          <LazyLibraryView
            openMenuSeq={libraryMenuSeq}
            hasBottomMenuButton
            onCloudExitChange={handleCloudExitChange}
          />
        )}

        {route.name === 'reader' && (
          <LazyReaderView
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

        {route.name === 'settings' && <LazySettingsView />}
      </main>

      {isGlobalDragging && (
        <div class="library-drop-overlay" data-testid="book-dropzone">
          <div class="library-drop-overlay-card card">
            <strong>{t('library.dropOverlayHint')}</strong>
          </div>
        </div>
      )}

      {globalDropBusyLabel && (
        <div class="library-drop-overlay" data-testid="global-drop-busy">
          <div class="library-drop-overlay-card card">
            <strong>{globalDropBusyLabel}</strong>
          </div>
        </div>
      )}

      {globalArchiveChoice && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="global-archive-picker"
        >
          <div class="modal-card modal-card-wide card">
            <h3 style={{ marginTop: 0 }}>
              {t('library.archiveMultiTitle', { name: globalArchiveChoice.archiveName })}
            </h3>
            <ul class="archive-entry-list">
              {globalArchiveChoice.entries.map((entry) => (
                <li key={entry.entryIndex} class="archive-entry-row">
                  <span>{entry.fileName}</span>
                  <button
                    type="button"
                    class="nav-btn"
                    onClick={() => void handlePickGlobalArchiveBook(entry)}
                  >
                    {t('library.openSelected')}
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" class="nav-btn" onClick={() => setGlobalArchiveChoice(null)}>
              {t('library.cancelArchive')}
            </button>
          </div>
        </div>
      )}

      {!hideAppChrome && (
        <nav
          class="app-bottom-bar reader-bottom-bar"
          data-testid="app-bottom-bar"
          aria-label={t('app.name')}
          onTouchStart={handleTopbarTouchStart}
          onTouchEnd={handleTopbarTouchEnd}
        >
          <div class="reader-bottom-bar-left">
            {route.name === 'library' && !exitCloud ? (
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
                  if (route.name === 'library' && exitCloud) exitCloud();
                  else navigateTo({ name: 'library' });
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
