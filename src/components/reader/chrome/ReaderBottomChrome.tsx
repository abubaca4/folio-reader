import {
  BackHistoryIcon,
  BookmarkIcon,
  FullscreenIcon,
  LibraryIcon,
  MenuIcon,
  SearchIcon,
  ThemeModeIcon,
  TocIcon,
} from '@/components/icons';
import { SettingsNavButton } from '@/components/SettingsNavButton';
import { globalPercentToLocation } from '@/reader/chapterMetrics';
import { navigateTo } from '@/router/hashRouter';
import { ChapterTickProgressBar, ReaderStatusBar } from './ReaderBars';
import type { ReaderPresentationProps } from '../view/useReaderController';

export function ReaderBottomChrome({ model, props }: ReaderPresentationProps) {
  const { isFullscreen } = props;
  const { settings } = model.preferences;
  const { book } = model.bookState;
  const { fixedPages, sheet, noSections } = model.modes;
  const { setShowJump } = model.overlays;
  const { lastSyncAt, hasCloudSync, isSyncingCloud, syncError } = model.syncStatus;
  const { isMobileViewport, bottomChromeRef } = model.chrome;
  const { jumpToLocation } = model.navigation;
  const { handleManualSync } = model.actions;
  const { metrics } = model;
  const { currentPercent } = model;

  return (
    <>
      {book && (
        <div ref={bottomChromeRef} class="reader-bottom-chrome">
          {(!isFullscreen || settings.showProgressBarInFullscreen) && (
            <ChapterTickProgressBar
              metrics={metrics}
              globalPercent={currentPercent}
              showTicks={!noSections && !fixedPages}
              onClick={() => setShowJump(true)}
              onSeek={
                isMobileViewport
                  ? undefined
                  : (pct) => jumpToLocation(globalPercentToLocation(metrics, pct))
              }
            />
          )}

          {!isFullscreen && (
            <ReaderStatusBar
              book={book}
              metrics={metrics}
              globalPercent={currentPercent}
              showVirtualPage={!sheet}
              hasCloudSync={hasCloudSync}
              lastSyncAt={lastSyncAt}
              isSyncing={isSyncingCloud}
              syncError={syncError}
              onManualSync={handleManualSync}
              onOpenJumpTo={() => setShowJump(true)}
            />
          )}

          {!isFullscreen && <ReaderToolbar model={model} props={props} />}
        </div>
      )}
    </>
  );
}
function ReaderToolbar({ model, props }: ReaderPresentationProps) {
  return (
    <div class="reader-bottom-bar" data-testid="reader-bottom-bar">
      <ReaderToolbarNavigation model={model} />
      <ReaderToolbarActions model={model} props={props} />
    </div>
  );
}
function ReaderToolbarNavigation({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { t } = model.i18n;
  const { navHistory } = model.bookState;
  const { setShowDrawer } = model.overlays;
  const { handleNavBack } = model.navigation;

  return (
    <div class="reader-bottom-bar-left">
      <button
        type="button"
        class="nav-btn bar-icon-btn"
        data-testid="reader-library-btn"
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
      <button
        type="button"
        class="nav-btn bar-icon-btn"
        data-testid="reader-menu-btn"
        aria-label={t('reader.menu')}
        title={t('reader.menu')}
        onClick={(e) => {
          (e.currentTarget as HTMLButtonElement).blur();
          setShowDrawer((v) => !v);
        }}
      >
        <MenuIcon className="bar-icon" />
        <span class="bottom-bar-label">{t('reader.menu')}</span>
      </button>
      <SettingsNavButton label={t('nav.settings')} testId="reader-settings-btn" />
      {navHistory.length > 0 && (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="reader-back-history-btn"
          aria-label={t('reader.navBack')}
          title={t('reader.navBack')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            handleNavBack();
          }}
        >
          <BackHistoryIcon className="bar-icon" />
        </button>
      )}
    </div>
  );
}
function ReaderToolbarActions({ model, props }: ReaderPresentationProps) {
  const { themeMode, onCycleTheme, onFullscreenChange } = props;
  const { t } = model.i18n;
  const { fixedPages, hasToc } = model.modes;
  const { setShowNavigation, setShowSearch } = model.overlays;
  const { handleToggleBookmark } = model.actions;
  const { activeBookmark } = model;
  const { showFullscreenButton } = model;

  return (
    <div class="reader-bottom-bar-right">
      {showFullscreenButton && (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="reader-fullscreen-btn"
          aria-label={t('reader.fullscreen')}
          title={t('reader.fullscreen')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            onFullscreenChange(true);
          }}
        >
          <FullscreenIcon className="bar-icon" />
          <span class="bottom-bar-label">{t('reader.fullscreen')}</span>
        </button>
      )}
      <button
        type="button"
        class="nav-btn bar-icon-btn"
        data-testid="reader-theme-cycle-btn"
        aria-label={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
        title={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
        onClick={(e) => {
          (e.currentTarget as HTMLButtonElement).blur();
          onCycleTheme();
        }}
      >
        <ThemeModeIcon mode={themeMode} className="bar-icon" />
        <span class="bottom-bar-label">{t(`theme.${themeMode}`)}</span>
      </button>
      {hasToc && (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="toggle-toc-btn"
          aria-label={t('reader.toc')}
          title={t('reader.toc')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            setShowNavigation(true);
          }}
        >
          <TocIcon className="bar-icon" />
          <span class="bottom-bar-label">{t('reader.tocShort')}</span>
        </button>
      )}
      {!fixedPages && (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="reader-search-btn"
          aria-label={t('reader.searchTitle')}
          title={t('reader.searchTitle')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            setShowSearch(true);
          }}
        >
          <SearchIcon className="bar-icon" />
          <span class="bottom-bar-label">{t('reader.searchShort')}</span>
        </button>
      )}
      <button
        type="button"
        class={`nav-btn bar-icon-btn ${activeBookmark ? 'nav-btn-active' : ''}`}
        data-testid="reader-bookmark-btn"
        aria-pressed={activeBookmark}
        aria-label={t('reader.bookmarkShort')}
        title={t('reader.bookmarkShort')}
        onClick={(e) => {
          (e.currentTarget as HTMLButtonElement).blur();
          handleToggleBookmark();
        }}
      >
        <BookmarkIcon active={activeBookmark} className="bar-icon" />
        <span class="bottom-bar-label">{t('reader.bookmarkShort')}</span>
      </button>
    </div>
  );
}
