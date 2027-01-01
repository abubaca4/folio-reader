import { useCallback, useState } from 'preact/hooks';
import { AppBottomBar } from './app/AppBottomBar';
import { GlobalDropOverlays } from './app/GlobalDropOverlays';
import { useLanguageMenu, useLanguageMenuDismissal } from './app/TopbarLanguagePicker';
import { useTopbarSwipe } from './app/topbarSwipe';
import { useAppRouting, useCachedBook } from './app/useAppRouting';
import { useAppStartup } from './app/useAppStartup';
import { nextThemeMode, useAppTheme, useCustomAssetRevision } from './app/useAppTheme';
import { useGlobalDrop } from './app/useGlobalDrop';
import { useFullscreenTracking, useReaderChrome, useReaderFullscreen } from './app/useReaderChrome';
import { useArchiveChoice } from './components/archive/useArchiveChoice';
import { lazyView } from './components/lazyView';
import { t as translate, type LocaleMeta, useI18n } from './i18n';
import { AppBanners } from './pwa/AppBanners';
import { type AppViewRoute, getInitialAppRoute } from './router/hashRouter';
import { useReaderSettings } from './storage';
import type { ReaderSettings } from './types/reader';

export { resolveTopbarSwipeTab } from './app/topbarSwipe';

function loadingView() {
  return (
    <div class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </div>
  );
}

const LazyLibraryView = lazyView(
  () => import('./components/LibraryView').then((m) => m.LibraryView),
  loadingView
);
const LazyReaderView = lazyView(
  () => import('./components/reader/ReaderView').then((m) => m.ReaderView),
  loadingView
);
const LazySettingsView = lazyView(
  () => import('./components/SettingsView').then((m) => m.SettingsView),
  loadingView
);

export interface AppProps {
  needRefresh?: boolean;
  onReloadPwa?: () => void;
  availableLocales?: readonly LocaleMeta[];
}

export function App({ needRefresh = false, onReloadPwa, availableLocales }: AppProps) {
  const { t, preference, setPreference } = useI18n();
  const [settings, updateSettings] = useReaderSettings();
  const [route, setRoute] = useState(getInitialAppRoute);
  const fullscreen = useReaderFullscreen();
  const [libraryMenuSeq, setLibraryMenuSeq] = useState(0);
  const [exitCloud, setExitCloud] = useState<(() => void) | null>(null);
  const handleCloudExitChange = useCallback((exit: (() => void) | null) => {
    setExitCloud(() => exit);
  }, []);
  const [cloudConfigNotice, setCloudConfigNotice] = useState<string | null>(null);
  const archiveChoice = useArchiveChoice();
  const languageMenu = useLanguageMenu(availableLocales);
  const customAssetsRev = useCustomAssetRevision();
  const [hasCachedBook, setHasCachedBook] = useCachedBook(route.name);
  const drop = useGlobalDrop(route.name, archiveChoice, setHasCachedBook, t);
  useAppStartup(t, setRoute, fullscreen.setIsReaderFullscreen, setCloudConfigNotice);
  useFullscreenTracking(route.name, fullscreen.setIsReaderFullscreen);
  useAppRouting(route, setRoute, fullscreen.handleFullscreenChange);
  useLanguageMenuDismissal(languageMenu);
  useAppTheme(settings, customAssetsRev);

  const isReaderRoute = route.name === 'reader';
  const readerChrome = useReaderChrome(isReaderRoute);
  const swipe = useTopbarSwipe(route.name);
  const { appShellRef, isDocumentScroll, isMobileCollapsible } = readerChrome;
  const onCycleTheme = () =>
    updateSettings((prev) => ({ ...prev, themeMode: nextThemeMode(prev.themeMode) }));

  return (
    <div
      ref={appShellRef}
      class={`app-shell ${isReaderRoute ? 'app-shell-reader' : ''} ${isReaderRoute && isDocumentScroll ? 'app-shell-document-scroll' : ''} ${isReaderRoute && isMobileCollapsible ? 'app-shell-collapsible' : ''}`}
    >
      <AppBanners showUpdate={!isReaderRoute && needRefresh} onReloadPwa={onReloadPwa} />
      <AppMain
        {...{
          route,
          settings,
          fullscreen,
          readerChrome,
          handleCloudExitChange,
          libraryMenuSeq,
          onCycleTheme,
          cloudConfigNotice,
          drop,
          setCloudConfigNotice,
        }}
      />
      <GlobalDropOverlays drop={drop} />
      {!isReaderRoute && (
        <AppBottomBar
          routeName={route.name}
          themeMode={settings.themeMode}
          onOpenLibraryMenu={() => setLibraryMenuSeq((s) => s + 1)}
          {...{
            exitCloud,
            hasCachedBook,
            onCycleTheme,
            languageMenu,
            preference,
            setPreference,
            swipe,
          }}
        />
      )}
    </div>
  );
}

function AppMain({
  route,
  settings,
  fullscreen: { isReaderFullscreen, handleFullscreenChange },
  readerChrome: { appShellRef, setIsMobileCollapsible, setIsDocumentScroll },
  handleCloudExitChange,
  libraryMenuSeq,
  onCycleTheme,
  cloudConfigNotice,
  setCloudConfigNotice,
  drop,
}: {
  route: AppViewRoute;
  settings: ReaderSettings;
  fullscreen: ReturnType<typeof useReaderFullscreen>;
  readerChrome: ReturnType<typeof useReaderChrome>;
  handleCloudExitChange: (exit: (() => void) | null) => void;
  libraryMenuSeq: number;
  onCycleTheme: () => void;
  cloudConfigNotice: string | null;
  setCloudConfigNotice: (notice: string | null) => void;
  drop: ReturnType<typeof useGlobalDrop>;
}) {
  const isReaderRoute = route.name === 'reader';
  return (
    <main
      class={`main-content ${isReaderRoute ? 'main-content-reader' : ''} ${isReaderRoute && isReaderFullscreen ? 'main-content-fullscreen' : ''} ${isReaderRoute && isReaderFullscreen && settings.extendedReadingArea ? 'main-content-extended' : ''}`}
    >
      {cloudConfigNotice && (
        <AppNotice
          text={cloudConfigNotice}
          testId="cloud-config-toast"
          onClose={() => setCloudConfigNotice(null)}
        />
      )}
      {drop.globalDropError && (
        <AppNotice
          text={drop.globalDropError}
          testId="global-drop-error"
          error
          onClose={() => drop.setGlobalDropError(null)}
        />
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
          automaticResume={route.automaticResume}
          themeMode={settings.themeMode}
          onCycleTheme={onCycleTheme}
          isFullscreen={isReaderFullscreen}
          onFullscreenChange={handleFullscreenChange}
          appShellRef={appShellRef}
          onMobileCollapsibleChange={setIsMobileCollapsible}
          onDocumentScrollChange={setIsDocumentScroll}
        />
      )}
      {route.name === 'settings' && <LazySettingsView />}
    </main>
  );
}

function AppNotice({
  text,
  testId,
  error,
  onClose,
}: {
  text: string;
  testId: string;
  error?: boolean;
  onClose: () => void;
}) {
  return (
    <div
      class={error ? 'pwa-banner error-box' : 'pwa-banner'}
      role={error ? 'alert' : 'status'}
      data-testid={testId}
    >
      <span>{text}</span>
      <button type="button" class="nav-btn" onClick={onClose}>
        {translate('common.close')}
      </button>
    </div>
  );
}
