import type { useI18n } from '@/i18n';
import { navigateTo } from '@/router/hashRouter';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import type { BookStateRecord } from '@/types/book';
import { useReaderController } from './view/useReaderController';
import { ReaderArticle } from './view/ReaderArticle';
import { ReaderBottomChrome } from './chrome/ReaderBottomChrome';
import { ReaderDrawer } from './dialogs/ReaderDrawer';
import { ReaderDialogs } from './dialogs/ReaderDialogs';
import './continuous/MarkdownProse.css';

export { resolveDesktopExitFullscreenCompact } from './chrome/useDesktopExitGutter';

type ThemeCycleMode = 'light' | 'dark' | 'auto';

export interface ReaderViewProps {
  pathHash?: string;
  automaticResume?: boolean;
  themeMode: ThemeCycleMode;
  onCycleTheme: () => void;
  isFullscreen: boolean;
  onFullscreenChange: (fullscreen: boolean) => void;
  appShellRef?: { current: HTMLDivElement | null };
  onMobileCollapsibleChange?: (collapsible: boolean) => void;
  onDocumentScrollChange?: (documentScroll: boolean) => void;
  remoteStateCandidate?: BookStateRecord | null;
}

export function ReaderView(props: ReaderViewProps) {
  const model = useReaderController(props);
  const { t } = model.i18n;
  const { isFullscreen, onFullscreenChange } = props;
  const { settings } = model.preferences;
  const { book, errorMsg } = model.bookState;
  const { fixedPages, sheet } = model.modes;
  const { toastMsg } = model.toast;
  const {
    isMobileViewport,
    desktopExitCompact,
    isDocumentScroll,
    isMobileCollapsible,
    readerShellRef,
  } = model.chrome;
  const { loading } = model.chapterLifecycle;
  const { showExitFullscreenButton } = model;
  if (!book && !loading) return <ReaderUnavailable error={errorMsg} t={t} />;

  return (
    <div
      ref={readerShellRef}
      class={`reader-shell ${fixedPages ? 'reader-pdf' : ''} ${isFullscreen ? 'reader-shell-fullscreen' : ''} ${isFullscreen && settings.extendedReadingArea ? 'reader-shell-extended' : ''} ${isDocumentScroll ? 'reader-shell-document-scroll' : ''} ${isMobileCollapsible ? 'reader-shell-collapsible' : ''}`}
      data-document-sheet={sheet}
      data-testid="reader-view"
      lang={normalizeBookLanguage(book?.language)}
    >
      {showExitFullscreenButton && !isMobileViewport && (
        <DesktopExitFullscreen
          compact={desktopExitCompact}
          t={t}
          onExit={() => onFullscreenChange(false)}
        />
      )}

      <ReaderArticle model={model} props={props} />
      <ReaderBottomChrome model={model} props={props} />
      {toastMsg && (
        <div class="reader-toast" role="status" data-testid="reader-toast">
          {toastMsg}
        </div>
      )}

      <ReaderDrawer model={model} />
      <ReaderDialogs model={model} />
    </div>
  );
}

type ReaderTranslator = ReturnType<typeof useI18n>['t'];

function DesktopExitFullscreen({
  compact,
  onExit,
  t,
}: {
  compact: boolean;
  onExit: () => void;
  t: ReaderTranslator;
}) {
  return (
    <button
      type="button"
      class={`fullscreen-exit-pill fullscreen-exit-pill-desktop ${compact ? 'fullscreen-exit-pill-compact' : ''}`}
      data-testid="exit-fullscreen-btn"
      data-compact={compact ? 'true' : 'false'}
      aria-label={t('reader.exitFullscreen')}
      title={t('reader.exitFullscreen')}
      onClick={(e) => {
        (e.currentTarget as HTMLButtonElement).blur();
        onExit();
      }}
    >
      {compact ? '×' : t('reader.exitFullscreen')}
    </button>
  );
}

function ReaderUnavailable({ error, t }: { error: string | null; t: ReaderTranslator }) {
  return (
    <section class="card" data-testid="reader-view">
      <h1>{t('nav.reader')}</h1>
      {error ? (
        <div role="alert" class="error-banner">
          {error}
        </div>
      ) : (
        <p>{t('reader.noBookSelected')}</p>
      )}
      <button type="button" class="primary-btn" onClick={() => navigateTo({ name: 'library' })}>
        {t('reader.backToLibrary')}
      </button>
    </section>
  );
}
