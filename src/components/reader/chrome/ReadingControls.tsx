import { AnimationIcon, FontSizeIcon, ReadingModeIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import type { PageTurnAnimation, ReadingMode } from '@/types/reader';

interface ReadingModeControlsProps {
  enabled: boolean;
  isPlainText: boolean;
  readingMode: ReadingMode;
  animation: PageTurnAnimation;
  onMode: (mode: ReadingMode) => void;
  onAnimation: (animation: PageTurnAnimation) => void;
}

export function ReadingModeControls({
  enabled,
  isPlainText,
  readingMode,
  animation,
  onMode,
  onAnimation,
}: ReadingModeControlsProps) {
  const { t } = useI18n();
  if (!enabled) return null;
  return (
    <>
      <label class="drawer-control-row">
        <span class="drawer-control-label">
          <ReadingModeIcon className="bar-icon" />
          <span>{t('reader.modeLabel')}</span>
        </span>
        <select
          id="reading-mode-select"
          class="select-control"
          data-testid="reading-mode-select"
          value={readingMode}
          onChange={(e) => {
            const el = e.currentTarget as HTMLSelectElement;
            el.blur();
            onMode(el.value as ReadingMode);
          }}
        >
          <option value="paginated">{t('reader.modePaginated')}</option>
          <option value="chapter-scroll">
            {t(isPlainText ? 'reader.modeTextScroll' : 'reader.modeChapterScroll')}
          </option>
          <option value="continuous-scroll">{t('reader.modeContinuousScroll')}</option>
        </select>
      </label>

      {readingMode === 'paginated' && (
        <label class="drawer-control-row">
          <span class="drawer-control-label">
            <AnimationIcon className="bar-icon" />
            <span>{t('reader.animationShort')}</span>
          </span>
          <select
            class="select-control"
            data-testid="page-animation-select"
            value={animation}
            onChange={(e) => {
              const el = e.currentTarget as HTMLSelectElement;
              el.blur();
              onAnimation(el.value as PageTurnAnimation);
            }}
          >
            <option value="slide">{t('reader.animationSlide')}</option>
            <option value="fade">{t('reader.animationFade')}</option>
            <option value="cover">{t('reader.animationCover')}</option>
            <option value="none">{t('reader.animationNone')}</option>
          </select>
        </label>
      )}
    </>
  );
}

interface FontSizeControlsProps {
  enabled: boolean;
  body: { size: number; min: number; max: number };
  onStep: (delta: number) => void;
}

export function FontSizeControls({ enabled, body, onStep }: FontSizeControlsProps) {
  const { t } = useI18n();
  if (!enabled) return null;
  return (
    <>
      <div class="drawer-inline-row">
        <span class="drawer-control-label">
          <FontSizeIcon className="bar-icon" />
          <span>
            {t('reader.fontSizeLabel')}: {body.size}px
          </span>
        </span>
        <div class="search-nav-btns">
          <button
            type="button"
            class="nav-btn"
            data-testid="drawer-font-dec-btn"
            disabled={body.size <= body.min}
            onClick={() => onStep(-1)}
          >
            A-
          </button>
          <button
            type="button"
            class="nav-btn"
            data-testid="drawer-font-inc-btn"
            disabled={body.size >= body.max}
            onClick={() => onStep(1)}
          >
            A+
          </button>
        </div>
      </div>
    </>
  );
}
