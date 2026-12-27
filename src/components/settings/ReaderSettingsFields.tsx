import { useI18n } from '@/i18n';
import type { DeviceLocalSettings, ReaderSettings, ReadingMode } from '@/types/reader';

export const readingModeLabels = {
  paginated: 'reader.modePaginated',
  'chapter-scroll': 'reader.modeChapterScroll',
  'continuous-scroll': 'reader.modeContinuousScroll',
} as const;

interface ReaderSettingsFieldsProps {
  settings: ReaderSettings;
  deviceSettings: DeviceLocalSettings;
  showModePicker: boolean;
  updateSettings: (updater: (previous: ReaderSettings) => ReaderSettings) => void;
  updateDeviceSettings: (updater: (previous: DeviceLocalSettings) => DeviceLocalSettings) => void;
}

export function ReaderSettingsFields({
  settings,
  deviceSettings,
  showModePicker,
  updateSettings,
  updateDeviceSettings,
}: ReaderSettingsFieldsProps) {
  const { t } = useI18n();
  return (
    <>
      {showModePicker && (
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
      )}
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
        <label class="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-ask-document-layout"
            checked={deviceSettings.askDocumentLayout}
            onChange={(event) => {
              const askDocumentLayout = event.currentTarget.checked;
              updateDeviceSettings((prev) => ({ ...prev, askDocumentLayout }));
            }}
          />
          <span>{t('settings.askDocumentLayout')}</span>
        </label>
        <label class="settings-field">
          <span>{t('settings.brokenImages')}</span>
          <select
            class="select-control"
            data-testid="settings-broken-images"
            value={deviceSettings.brokenImages}
            onChange={(event) => {
              const brokenImages = event.currentTarget.value === 'skip' ? 'skip' : 'show';
              updateDeviceSettings((prev) => ({ ...prev, brokenImages }));
            }}
          >
            <option value="show">{t('settings.brokenImagesShow')}</option>
            <option value="skip">{t('settings.brokenImagesSkip')}</option>
          </select>
        </label>
      </div>
    </>
  );
}
