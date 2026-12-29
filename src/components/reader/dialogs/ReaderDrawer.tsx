import {
  BookmarkIcon,
  GlobeIcon,
  InfoIcon,
  NextChapterIcon,
  PrevChapterIcon,
} from '@/components/icons';
import { getRegisteredLocales, type LanguagePreference } from '@/i18n';
import { FontSizeControls, ReadingModeControls } from '../chrome/ReadingControls';
import type { ReaderPresentationProps } from '../view/useReaderController';

export function ReaderDrawer({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { t } = model.i18n;
  const { settings, updateSettings, fontSizes, changeBodySize } = model.preferences;
  const { book } = model.bookState;
  const { isPlainText, reflowControls, readingMode, hasToc } = model.modes;
  const { showDrawer, setShowDrawer, setShowNavigation, setShowInfo } = model.overlays;
  const { handleModeSwitch } = model.actions;

  return (
    <>
      {book && showDrawer && (
        <div
          class="drawer-backdrop"
          data-testid="reader-drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowDrawer(false);
          }}
        >
          <aside class="reader-drawer card" data-testid="reader-drawer">
            <div class="modal-header-row">
              <strong>{book.title}</strong>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.close')}
                onClick={() => setShowDrawer(false)}
              >
                ×
              </button>
            </div>

            <div class="drawer-actions-col">
              {!hasToc && (
                <button
                  type="button"
                  class="nav-btn drawer-action-btn"
                  data-testid="reader-bookmarks-btn"
                  onClick={() => {
                    setShowDrawer(false);
                    setShowNavigation(true);
                  }}
                >
                  <BookmarkIcon active={false} className="bar-icon" />
                  <span>{t('reader.bookmarks')}</span>
                </button>
              )}
              <button
                type="button"
                class="nav-btn drawer-action-btn"
                data-testid="toggle-info-btn"
                onClick={() => {
                  setShowDrawer(false);
                  setShowInfo(true);
                }}
              >
                <InfoIcon className="bar-icon" />
                <span>{t('reader.metadata')}</span>
              </button>

              <hr class="drawer-divider" />

              <ReadingModeControls
                enabled={reflowControls && book.format !== 'md'}
                isPlainText={isPlainText}
                readingMode={readingMode}
                animation={settings.pageTurnAnimation}
                onMode={handleModeSwitch}
                onAnimation={(pageTurnAnimation) =>
                  updateSettings((prev) => ({ ...prev, pageTurnAnimation }))
                }
              />
              <ReaderLanguageControl i18n={model.i18n} />
              <ReaderDrawerChapters model={model} />
              <FontSizeControls
                enabled={reflowControls}
                body={fontSizes.body}
                onStep={(delta) => changeBodySize((size) => size + delta)}
              />
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
function ReaderLanguageControl({ i18n }: { i18n: ReaderPresentationProps['model']['i18n'] }) {
  const { t, preference, setPreference } = i18n;
  return (
    <label class="drawer-control-row">
      <span class="drawer-control-label">
        <GlobeIcon className="bar-icon" />
        <span>{t('language.label')}</span>
      </span>
      <select
        class="select-control"
        data-testid="drawer-lang-select"
        value={preference}
        onChange={(e) => {
          const el = e.currentTarget as HTMLSelectElement;
          el.blur();
          setPreference(el.value as LanguagePreference);
        }}
      >
        <option value="auto">{t('language.auto')}</option>
        {getRegisteredLocales().map((loc) => (
          <option key={loc.code} value={loc.code}>
            {loc.nativeName}
          </option>
        ))}
      </select>
    </label>
  );
}
function ReaderDrawerChapters({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { t } = model.i18n;
  const { book, chapterIndex } = model.bookState;
  const { fixedPages, noSections } = model.modes;
  const { setShowDrawer } = model.overlays;
  const { navigateToTarget } = model.navigation;

  return (
    <>
      {book && !noSections && !fixedPages && book.chapterCount > 1 && (
        <div class="drawer-inline-row">
          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="prev-chapter-btn"
            disabled={chapterIndex <= 0}
            onClick={() => {
              setShowDrawer(false);
              navigateToTarget(chapterIndex - 1, { kind: 'start' });
            }}
          >
            <PrevChapterIcon className="bar-icon" />
            <span>{t('reader.prevChapter')}</span>
          </button>
          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="next-chapter-btn"
            disabled={chapterIndex >= book.chapterCount - 1}
            onClick={() => {
              setShowDrawer(false);
              navigateToTarget(chapterIndex + 1, { kind: 'start' });
            }}
          >
            <span>{t('reader.nextChapter')}</span>
            <NextChapterIcon className="bar-icon" />
          </button>
        </div>
      )}
    </>
  );
}
