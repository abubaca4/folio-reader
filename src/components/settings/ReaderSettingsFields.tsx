import { useI18n } from '@/i18n';
import type { ReaderSettings, ReadingMode } from '@/types/reader';

export const readingModeLabels = {
  paginated: 'reader.modePaginated',
  'chapter-scroll': 'reader.modeChapterScroll',
  'continuous-scroll': 'reader.modeContinuousScroll',
} as const;

interface ReaderSettingsFieldsProps {
  settings: ReaderSettings;
  updateSettings: (updater: (previous: ReaderSettings) => ReaderSettings) => void;
}

export function ReaderSettingsFields({ settings, updateSettings }: ReaderSettingsFieldsProps) {
  const { t } = useI18n();
  return (
    <>
      <label class="settings-field">
        <span>{t('reader.modeLabel')}</span>
        <select
          class="select-control"
          value={settings.readingMode}
          onChange={(event) => {
            const readingMode = event.currentTarget.value as ReadingMode;
            updateSettings((prev) => ({ ...prev, readingMode }));
          }}
        >
          {Object.entries(readingModeLabels).map(([id, label]) => (
            <option key={id} value={id}>
              {t(label)}
            </option>
          ))}
        </select>
      </label>
      <div class="settings-toggles">
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={settings.showProgressBarInFullscreen}
            onChange={(event) => {
              const showProgressBarInFullscreen = event.currentTarget.checked;
              updateSettings((prev) => ({ ...prev, showProgressBarInFullscreen }));
            }}
          />
          <span>{t('settings.showProgressFullscreen')}</span>
        </label>
        <label class="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-show-header-fullscreen"
            checked={settings.showHeaderInFullscreen}
            onChange={(event) => {
              const showHeaderInFullscreen = event.currentTarget.checked;
              updateSettings((prev) => ({ ...prev, showHeaderInFullscreen }));
            }}
          />
          <span>{t('settings.showHeaderFullscreen')}</span>
        </label>
      </div>
    </>
  );
}
