import { t } from '@/i18n';
import { THEME_PRESETS } from '@/styles/themePresets';
import type { CustomAssetRecord, ReaderSettings, ThemeProfile } from '@/types/reader';
import { SettingsRange } from './SettingsEditor';
import type { SettingsGroup } from './SettingsMenu';
import type { SettingsUpdater } from './useSettingsDraft';

const PRESETS = {
  light: [
    ['day', 'settings.presetDay'],
    ['sepia', 'settings.presetSepia'],
  ],
  dark: [
    ['night', 'settings.presetNight'],
    ['amoled', 'settings.presetAmoled'],
  ],
} as const;

type ProfileUpdater = (updater: (previous: ThemeProfile) => ThemeProfile) => void;

export function ThemeProfilesSection({
  group,
  mobile,
  settings,
  updateSettings,
  customBgs,
}: {
  group: SettingsGroup | null;
  mobile: boolean;
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
  customBgs: CustomAssetRecord[];
}) {
  if (group !== 'light' && group !== 'dark') return null;
  const profileKey = group === 'dark' ? 'darkProfile' : 'lightProfile';
  const activeEditedProfile = settings[profileKey];
  const updateProfile: ProfileUpdater = (updater) => {
    updateSettings((prev) => ({ ...prev, [profileKey]: updater(prev[profileKey]) }));
  };
  return (
    <section class="card" data-testid="theme-profiles-section">
      <div style={{ marginTop: '12px' }}>
        <span class="muted" style={{ fontSize: '0.85rem', display: 'block', marginBottom: '6px' }}>
          {t('settings.presetsLabel')}
        </span>
        <div class="settings-preset-bar">
          {PRESETS[group].map(([id, label]) => (
            <button
              key={id}
              type="button"
              class={`nav-btn ${activeEditedProfile.presetId === id ? 'nav-btn-active' : ''}`}
              data-testid={`preset-${id}-btn`}
              onClick={() =>
                updateProfile((prev) => ({
                  ...THEME_PRESETS[id],
                  backgroundAssetId: prev.backgroundAssetId,
                }))
              }
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
      <ThemeColors {...{ activeEditedProfile, updateProfile }} />
      <ThemeBackground {...{ mobile, activeEditedProfile, customBgs, updateProfile }} />
    </section>
  );
}

function ThemeColors({
  activeEditedProfile,
  updateProfile,
}: {
  activeEditedProfile: ThemeProfile;
  updateProfile: ProfileUpdater;
}) {
  const colorEntries: Array<{
    key: 'bgColor' | 'appBgColor' | 'textColor' | 'linkColor' | 'statusBgColor' | 'statusTextColor';
    label: string;
  }> = [
    { key: 'bgColor', label: t('settings.colorPageBg') },
    { key: 'appBgColor', label: t('settings.colorAppBg') },
    { key: 'textColor', label: t('settings.colorText') },
    { key: 'linkColor', label: t('settings.colorLink') },
    { key: 'statusBgColor', label: t('settings.colorStatusBg') },
    { key: 'statusTextColor', label: t('settings.colorStatusText') },
  ];
  return (
    <div class="settings-section-grid" style={{ marginTop: '12px' }}>
      {colorEntries.map((entry) => (
        <label key={entry.key} class="settings-color-row">
          <span>{entry.label}</span>
          <input
            type="color"
            data-testid={`profile-color-${entry.key}`}
            value={activeEditedProfile[entry.key]}
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              updateProfile((prev) => ({
                ...prev,
                presetId: 'custom',
                [entry.key]: val,
              }));
            }}
          />
        </label>
      ))}
    </div>
  );
}

function ThemeBackground({
  activeEditedProfile,
  updateProfile,
  customBgs,
  mobile: isMobileSettings,
}: {
  activeEditedProfile: ThemeProfile;
  updateProfile: ProfileUpdater;
  customBgs: CustomAssetRecord[];
  mobile: boolean;
}) {
  return (
    <div class="settings-section-grid" style={{ marginTop: '10px' }}>
      <label class="settings-field">
        <span>{t('settings.backgroundImageLabel')}</span>
        <select
          class="select-control"
          data-testid="profile-bg-select"
          value={activeEditedProfile.backgroundAssetId ?? ''}
          onChange={(e) => {
            const val = (e.target as HTMLSelectElement).value;
            updateProfile((prev) => ({
              ...prev,
              backgroundAssetId: val || undefined,
            }));
          }}
        >
          <option value="">{t('settings.backgroundNone')}</option>
          {customBgs.map((bg) => (
            <option key={bg.id} value={bg.id}>
              {bg.name}
            </option>
          ))}
        </select>
      </label>

      {activeEditedProfile.backgroundAssetId && (
        <div class="settings-field">
          <span id={'settings-background-opacity-label'}>
            {t('settings.backgroundTintLabel', {
              percent: Math.round(activeEditedProfile.backgroundOpacity * 100),
            })}
          </span>
          <SettingsRange
            mobile={isMobileSettings}
            labelId={'settings-background-opacity-label'}
            visual
            data-testid="settings-background-opacity"
            min={0.05}
            max={0.75}
            step={0.05}
            value={activeEditedProfile.backgroundOpacity}
            onValue={(nextValue) =>
              updateProfile((prev) => ({
                ...prev,
                backgroundOpacity: nextValue,
              }))
            }
          />
        </div>
      )}
    </div>
  );
}
