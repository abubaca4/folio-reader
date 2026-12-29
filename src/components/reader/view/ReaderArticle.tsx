import { interceptChapterFragment } from '@/reader/session/readerFormat';
import { readerEditionKey } from '@/reader/session/readerLocation';
import { lazyView } from '../../lazyView';
import { PaginatedView } from '../PaginatedView';
import { formatReaderHeader } from '../chrome/ReaderBars';
import type { ReaderPresentationProps } from './useReaderController';
import { useReaderWheelZoom } from './useReaderWheelZoom';

export function ReaderArticle({ model, props }: ReaderPresentationProps) {
  const { isFullscreen, onFullscreenChange } = props;
  const { t } = model.i18n;
  const { settings } = model.preferences;
  const { book, errorMsg, chapterIndex } = model.bookState;
  const { location } = model.progress;
  const { isPlainText, fixedPages, sheet, readingMode, noSections } = model.modes;
  const { isMobileViewport, articleFrameRef, compactHeaderRef } = model.chrome;
  const { loading } = model.chapterLifecycle;
  const { navigateToTarget } = model.navigation;
  const { metrics } = model;
  const { currentPercent } = model;
  const { currentChapterTitle } = model;
  const { showExitFullscreenButton } = model;
  useReaderWheelZoom(model);

  return (
    <div
      ref={articleFrameRef}
      class="reader-article-frame"
      data-format={book?.format}
      onClickCapture={(event) => {
        const target = interceptChapterFragment(book, event);
        if (target) navigateToTarget(target.index, { kind: 'fragment', anchorId: target.id });
      }}
    >
      {book && (!isFullscreen || settings.showHeaderInFullscreen) && (
        <div
          ref={compactHeaderRef}
          class="reader-compact-header"
          data-testid="reader-compact-header"
        >
          <span class="reader-compact-header-text">
            {formatReaderHeader({
              useSheet: sheet,
              useBookTitle: noSections || fixedPages,
              book,
              chapterTitle: currentChapterTitle,
              chapterIndex,
              metrics,
              percent: currentPercent,
              paginated: readingMode === 'paginated' ? location : null,
            })}
          </span>
        </div>
      )}

      {showExitFullscreenButton && isMobileViewport && (
        <div class="fullscreen-exit-anchor">
          <button
            type="button"
            class="fullscreen-exit-pill"
            data-testid="exit-fullscreen-btn"
            aria-label={t('reader.exitFullscreen')}
            title={t('reader.exitFullscreen')}
            onClick={(e) => {
              (e.currentTarget as HTMLButtonElement).blur();
              onFullscreenChange(false);
            }}
          >
            {t('reader.exitFullscreen')}
          </button>
        </div>
      )}

      {loading && (
        <p class="reader-loading-state">
          {t(isPlainText ? 'reader.loadingText' : 'reader.loadingChapter')}
        </p>
      )}
      {errorMsg && <div class="error-banner">{errorMsg}</div>}

      <ReaderSurfaces model={model} props={props} />
    </div>
  );
}
function ReaderSurfaces({ model, props }: ReaderPresentationProps) {
  const { book, errorMsg, chapterIndex } = model.bookState;
  const { fixedPages } = model.modes;
  const { navigateToTarget } = model.navigation;
  const { handleLocationChange } = model.actions;

  return (
    <>
      {book && !errorMsg && fixedPages && (
        <PdfView
          key={readerEditionKey(book)}
          book={book}
          index={chapterIndex}
          onPage={(index) => navigateToTarget(index, { kind: 'start' }, false)}
          onLocationChange={handleLocationChange}
        />
      )}

      <ReaderPaginatedSurface model={model} props={props} />
      <ReaderScrollSurfaces model={model} />
    </>
  );
}
function ReaderPaginatedSurface({ model, props }: ReaderPresentationProps) {
  const { isFullscreen } = props;
  const { settings, fontSizes, changeBodySize } = model.preferences;
  const { book, errorMsg, turnRequest, navTarget } = model.bookState;
  const { anchorCaptureRef } = model.progress;
  const { readerShellRef } = model.chrome;
  const { fixedPages, sheet, reflowControls, readingMode } = model.modes;
  const { chapter, flow } = model.chapterLifecycle;
  const { handleRequestChapter } = model.navigation;
  const { handleLocationChange, handleOpenFootnote, handleTapZone } = model.actions;
  const { metrics } = model;
  const layoutSignature = [
    settings.typography.body.fontFamily,
    settings.typography.body.bold,
    settings.typography.body.italic,
    settings.typography.body.letterSpacingEm,
    settings.typography.body.lineHeight,
    settings.typography.heading.fontFamily,
    fontSizes.heading.size,
    fontSizes.status.size,
    settings.typography.marginHorizontalPx,
    settings.typography.marginVerticalPx,
    settings.typography.paragraphIndentEm,
    settings.typography.paragraphSpacing,
    settings.typography.textAlign,
    settings.typography.hyphenation,
    settings.desktopMaxWidthMode,
    settings.desktopMaxWidthPx,
    settings.extendedReadingArea,
    settings.showHeaderInFullscreen,
    isFullscreen,
  ].join('|');
  return (
    <>
      {book && !fixedPages && !errorMsg && readingMode === 'paginated' && chapter && (
        <PaginatedView
          key={sheet ? 'sheet' : 'book'}
          sheet={sheet}
          sheetFlow={flow}
          book={book}
          chapter={chapter}
          metrics={metrics}
          animation={sheet ? 'none' : settings.pageTurnAnimation}
          fontSize={sheet ? 16 : fontSizes.body.size}
          layoutSignature={layoutSignature}
          initialTarget={navTarget}
          turnRequest={turnRequest}
          enableTapZones={settings.enableTapZones}
          enableSwipe={settings.enableSwipe}
          enablePinchZoom={reflowControls && settings.enablePinchZoom}
          onRequestChapter={handleRequestChapter}
          onLocationChange={handleLocationChange}
          onOpenFootnote={(id) => void handleOpenFootnote(id)}
          onTapZone={handleTapZone}
          onFontSizeChange={(nextSize) => changeBodySize(() => nextSize)}
          anchorCaptureRef={anchorCaptureRef}
          readerShellRef={readerShellRef}
        />
      )}
    </>
  );
}
function ReaderScrollSurfaces({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { settings, fontSizes } = model.preferences;
  const { book, errorMsg, continuousBaseChapter, turnRequest, navTarget } = model.bookState;
  const { anchorCaptureRef } = model.progress;
  const { fixedPages, readingMode } = model.modes;
  const { handleScrollChromeDelta, getTopChromeInset, getBottomChromeInset } = model.chrome;
  const { chapter, repairChapter } = model.chapterLifecycle;
  const { handleRequestChapter } = model.navigation;
  const { handleLocationChange, handleOpenFootnote, handleTapZone } = model.actions;
  const { metrics } = model;

  return (
    <>
      {book && !fixedPages && !errorMsg && readingMode === 'chapter-scroll' && chapter && (
        <ChapterScrollView
          book={book}
          chapter={chapter}
          metrics={metrics}
          fontSize={fontSizes.body.size}
          animation={settings.pageTurnAnimation}
          enableTapZones={settings.enableTapZones}
          initialTarget={navTarget}
          turnRequest={turnRequest}
          onRequestChapter={handleRequestChapter}
          onLocationChange={handleLocationChange}
          onOpenFootnote={(id) => void handleOpenFootnote(id)}
          onTapZone={handleTapZone}
          anchorCaptureRef={anchorCaptureRef}
          onScrollDelta={handleScrollChromeDelta}
          getTopChromeInset={getTopChromeInset}
          getBottomChromeInset={getBottomChromeInset}
        />
      )}

      {book && !fixedPages && !errorMsg && readingMode === 'continuous-scroll' && (
        <ContinuousScrollView
          key={readerEditionKey(book)}
          book={book}
          onChapterUnavailable={repairChapter}
          initialChapterIndex={continuousBaseChapter}
          metrics={metrics}
          fontSize={fontSizes.body.size}
          animation={settings.pageTurnAnimation}
          enableTapZones={settings.enableTapZones}
          initialTarget={navTarget}
          turnRequest={turnRequest}
          onLocationChange={handleLocationChange}
          onOpenFootnote={(id) => void handleOpenFootnote(id)}
          onTapZone={handleTapZone}
          anchorCaptureRef={anchorCaptureRef}
          onScrollDelta={handleScrollChromeDelta}
          getTopChromeInset={getTopChromeInset}
          getBottomChromeInset={getBottomChromeInset}
        />
      )}
    </>
  );
}

const PdfView = lazyView(() => import('../PdfView').then((module) => module.PdfView));
const ChapterScrollView = lazyView(() =>
  import('../ChapterScrollView').then((module) => module.ChapterScrollView)
);
const ContinuousScrollView = lazyView(() =>
  import('../ContinuousScrollView').then((module) => module.ContinuousScrollView)
);
