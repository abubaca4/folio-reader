import { t } from '@/i18n';
import { DEFAULT_DEVICE_SETTINGS } from '@/storage';
import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  resolveReaderFontSizes,
} from '@/styles/themePresets';
import type { CustomAssetRecord, DeviceLocalSettings, ReaderSettings } from '@/types/reader';
import { FontGroupEditor } from './FontGroupEditor';
import { SettingsRange } from './SettingsEditor';
import type { SettingsGroup } from './SettingsMenu';
import type {
  DeviceSettingsUpdater,
  SettingsConfirmation,
  SettingsUpdater,
} from './useSettingsDraft';

const FONT_GROUPS = {
  body: { typography: 'body', desktopSize: 'desktopBodySizePx' },
  heading: { typography: 'heading', desktopSize: 'desktopHeadingSizePx' },
  status: { typography: 'statusAndNotes', desktopSize: 'desktopStatusSizePx' },
} as const;

export function TypographySettingsSection({
  group,
  mobile,
  viewportWidth,
  customFonts,
  settings,
  deviceSettings,
  updateSettings,
  updateDeviceSettings,
  setPendingDestructiveChange,
}: {
  group: SettingsGroup | null;
  mobile: boolean;
  viewportWidth: number;
  customFonts: CustomAssetRecord[];
  settings: ReaderSettings;
  deviceSettings: DeviceLocalSettings;
  updateSettings: SettingsUpdater;
  updateDeviceSettings: DeviceSettingsUpdater;
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void;
}) {
  if (
    group !== 'body' &&
    group !== 'heading' &&
    group !== 'status' &&
    group !== 'paragraphs' &&
    group !== 'alignment' &&
    group !== 'typographyReset'
  )
    return null;

  return (
    <section class="card" data-testid="typography-section">
      {group === 'typographyReset' && (
        <TypographyReset
          {...{ updateSettings, updateDeviceSettings, setPendingDestructiveChange }}
        />
      )}
      {(group === 'body' || group === 'heading' || group === 'status') && (
        <TypographyFontFields
          {...{
            group,
            mobile,
            viewportWidth,
            customFonts,
            settings,
            deviceSettings,
            updateSettings,
            updateDeviceSettings,
          }}
        />
      )}
      <div class="settings-section-grid" style={{ marginTop: '14px' }}>
        {group === 'paragraphs' && <ParagraphFields {...{ mobile, settings, updateSettings }} />}
        {group === 'alignment' && <TextAlignmentField {...{ settings, updateSettings }} />}
      </div>
      {group === 'alignment' && <HyphenationField {...{ settings, updateSettings }} />}
    </section>
  );
}

function TypographyFontFields({
  group,
  mobile,
  viewportWidth,
  customFonts,
  settings,
  deviceSettings,
  updateSettings,
  updateDeviceSettings,
}: {
  group: keyof typeof FONT_GROUPS;
  mobile: boolean;
  viewportWidth: number;
  customFonts: CustomAssetRecord[];
  settings: ReaderSettings;
  deviceSettings: DeviceLocalSettings;
  updateSettings: SettingsUpdater;
  updateDeviceSettings: DeviceSettingsUpdater;
}) {
  const { typography, desktopSize } = FONT_GROUPS[group];
  const { key, min, max, size } = resolveReaderFontSizes(deviceSettings, viewportWidth)[group];
  return (
    <FontGroupEditor
      testIdPrefix={group}
      mobile={mobile}
      value={{ ...settings.typography[typography], sizePx: size }}
      minSize={min}
      maxSize={max}
      sizeLabelKey={mobile ? 'settings.mobileFontSizePx' : 'settings.desktopFontSizePx'}
      onSizeChange={(sizePx) => updateDeviceSettings((prev) => ({ ...prev, [key]: sizePx }))}
      customFonts={customFonts}
      onChange={(font) =>
        updateSettings((prev) => ({
          ...prev,
          typography: {
            ...prev.typography,
            [typography]: { ...font, sizePx: prev[desktopSize] },
          },
        }))
      }
    />
  );
}

function TypographyReset({
  updateSettings,
  updateDeviceSettings,
  setPendingDestructiveChange,
}: {
  updateSettings: SettingsUpdater;
  updateDeviceSettings: DeviceSettingsUpdater;
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void;
}) {
  return (
    <div class="library-header-row">
      <button
        type="button"
        class="nav-btn"
        data-testid="reset-all-typography"
        onClick={() =>
          setPendingDestructiveChange({
            title: t('settings.resetAllTypography'),
            message: t('settings.resetTypographyConfirm'),
            label: t('common.confirm'),
            apply: () => {
              updateSettings((prev) => ({
                ...prev,
                fontSize: DEFAULT_BODY_FONT.sizePx,
                typography: {
                  ...DEFAULT_TYPOGRAPHY,
                  body: { ...DEFAULT_BODY_FONT },
                  heading: { ...DEFAULT_HEADING_FONT },
                  statusAndNotes: { ...DEFAULT_STATUS_FONT },
                },
              }));
              updateDeviceSettings((prev) => ({
                ...prev,
                mobileBodySizePx: DEFAULT_DEVICE_SETTINGS.mobileBodySizePx,
                desktopBodySizePx: DEFAULT_DEVICE_SETTINGS.desktopBodySizePx,
                mobileStatusSizePx: DEFAULT_DEVICE_SETTINGS.mobileStatusSizePx,
                desktopStatusSizePx: DEFAULT_DEVICE_SETTINGS.desktopStatusSizePx,
                mobileHeadingSizePx: DEFAULT_DEVICE_SETTINGS.mobileHeadingSizePx,
                desktopHeadingSizePx: DEFAULT_DEVICE_SETTINGS.desktopHeadingSizePx,
                desktopMaxWidthMode: DEFAULT_DEVICE_SETTINGS.desktopMaxWidthMode,
                desktopMaxWidthPx: DEFAULT_DEVICE_SETTINGS.desktopMaxWidthPx,
                marginHorizontalPx: DEFAULT_DEVICE_SETTINGS.marginHorizontalPx,
                marginVerticalPx: DEFAULT_DEVICE_SETTINGS.marginVerticalPx,
              }));
            },
          })
        }
      >
        {t('settings.resetAllTypography')}
      </button>
    </div>
  );
}

function ParagraphFields({
  mobile: isMobileSettings,
  settings,
  updateSettings,
}: {
  mobile: boolean;
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
}) {
  return (
    <>
      <div class="settings-field">
        <span id={'settings-paragraph-indent-label'}>
          {t('settings.paragraphIndent', {
            value: settings.typography.paragraphIndentEm.toFixed(1),
          })}
        </span>
        <SettingsRange
          mobile={isMobileSettings}
          labelId={'settings-paragraph-indent-label'}
          min={0}
          max={3.0}
          step={0.2}
          value={settings.typography.paragraphIndentEm}
          onValue={(nextValue) =>
            updateSettings((prev) => ({
              ...prev,
              typography: {
                ...prev.typography,
                paragraphIndentEm: nextValue,
              },
            }))
          }
        />
      </div>

      <div class="settings-field">
        <span id={'settings-paragraph-spacing-label'}>
          {t('settings.paragraphSpacing', {
            value: settings.typography.paragraphSpacing.toFixed(2),
          })}
        </span>
        <SettingsRange
          mobile={isMobileSettings}
          labelId={'settings-paragraph-spacing-label'}
          min={0}
          max={1.2}
          step={0.05}
          data-testid="typography-paragraph-spacing"
          value={settings.typography.paragraphSpacing}
          onValue={(nextValue) =>
            updateSettings((prev) => ({
              ...prev,
              typography: {
                ...prev.typography,
                paragraphSpacing: nextValue,
              },
            }))
          }
        />
      </div>
    </>
  );
}

function TextAlignmentField({
  settings,
  updateSettings,
}: {
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
}) {
  return (
    <label class="settings-field">
      <span>{t('settings.textAlign')}</span>
      <select
        class="select-control"
        data-testid="typography-text-align"
        value={settings.typography.textAlign}
        onChange={(e) =>
          updateSettings((prev) => ({
            ...prev,
            typography: {
              ...prev.typography,
              textAlign: (e.target as HTMLSelectElement).value as 'left' | 'justify',
            },
          }))
        }
      >
        <option value="left">{t('settings.alignLeft')}</option>
        <option value="justify">{t('settings.alignJustify')}</option>
      </select>
    </label>
  );
}

function HyphenationField({
  settings,
  updateSettings,
}: {
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
}) {
  return (
    <div class="settings-toggles" style={{ marginTop: '12px' }}>
      <label class="checkbox-row">
        <input
          type="checkbox"
          data-testid="typography-hyphenation"
          checked={settings.typography.hyphenation}
          onChange={(e) =>
            updateSettings((prev) => ({
              ...prev,
              typography: {
                ...prev.typography,
                hyphenation: (e.target as HTMLInputElement).checked,
              },
            }))
          }
        />
        <span>{t('settings.hyphenation')}</span>
      </label>
    </div>
  );
}
