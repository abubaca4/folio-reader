import { useId } from 'preact/hooks';
import { useI18n } from '@/i18n';
import type { DeviceLocalSettings } from '@/types/reader';

export function ParserSettingsFields({
  deviceSettings,
  updateDeviceSettings,
}: {
  deviceSettings: DeviceLocalSettings;
  updateDeviceSettings: (updater: (previous: DeviceLocalSettings) => DeviceLocalSettings) => void;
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
    </div>
  );
}
