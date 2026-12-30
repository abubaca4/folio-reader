import { useId } from 'preact/hooks';
import { useI18n } from '@/i18n';
import type { ZipCodepage } from '@/types/book';
import type { DeviceLocalSettings } from '@/types/reader';

export function ParserSettingsFields({
  deviceSettings,
  updateDeviceSettings,
  zipCodepage,
  onChangeZipCodepage,
}: {
  deviceSettings: DeviceLocalSettings;
  updateDeviceSettings: (updater: (previous: DeviceLocalSettings) => DeviceLocalSettings) => void;
  zipCodepage: ZipCodepage;
  onChangeZipCodepage: (value: ZipCodepage) => void;
}) {
  const { t } = useI18n();
  const help = useId();
  return (
    <div class="settings-toggles">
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
      <div class="settings-field">
        <label class="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-load-markdown-images"
            aria-describedby={help}
            checked={deviceSettings.loadMarkdownImages}
            onChange={(event) => {
              const loadMarkdownImages = event.currentTarget.checked;
              updateDeviceSettings((prev) => ({ ...prev, loadMarkdownImages }));
            }}
          />
          <span>{t('settings.loadMarkdownImages')}</span>
        </label>
        <small class="muted" id={help}>
          {t('settings.loadMarkdownImagesHelp')}
        </small>
      </div>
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
      <label class="settings-field">
        <span>{t('settings.zipCodepage')}</span>
        <select
          class="select-control"
          data-testid="settings-zip-codepage"
          value={zipCodepage}
          onChange={(event) => onChangeZipCodepage(event.currentTarget.value as ZipCodepage)}
        >
          <option value="auto">{t('settings.zipCodepageAuto')}</option>
          <option value="utf-8">UTF-8</option>
          <option value="cp866">CP866</option>
          <option value="windows-1251">Windows-1251</option>
        </select>
      </label>
    </div>
  );
}
