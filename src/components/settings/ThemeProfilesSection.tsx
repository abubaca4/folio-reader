import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '@/i18n';
import { MAX_PRESET_NAME, MAX_THEME_PRESETS, THEME_PRESETS } from '@/styles/themePresets';
import type {
  CustomAssetRecord,
  CustomThemePreset,
  ReaderSettings,
  ThemePresetId,
  ThemeProfile,
} from '@/types/reader';
import { SettingsRange } from './SettingsEditor';
import type { SettingsGroup } from './SettingsMenu';
import { type ThemeProfileChanges, updateCustomThemeProfile } from './themeProfileDraft';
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

type ProfileUpdater = (changes: ThemeProfileChanges) => void;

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
  const profileKey = `${group}Profile` as const;
  const activeEditedProfile = settings[profileKey];
  const updateProfile: ProfileUpdater = (changes) => {
    updateSettings((prev) => updateCustomThemeProfile(prev, group, changes));
  };
  return (
    <section class="card" data-testid="theme-profiles-section">
      <ThemePresetControls key={group} {...{ group, settings, updateSettings }} />
      <ThemeColors {...{ activeEditedProfile, updateProfile }} />
      <ThemeBackground {...{ mobile, activeEditedProfile, customBgs, updateProfile }} />
    </section>
  );
}

function ThemePresetControls({
  group,
  settings,
  updateSettings,
}: {
  group: 'light' | 'dark';
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
}) {
  const profileKey = `${group}Profile` as const;
  const presetsKey = `${group}Presets` as const;
  const profile = settings[profileKey];
  const presets = settings[presetsKey];
  const selectBuiltIn = (id: ThemePresetId) =>
    updateSettings((prev) => ({ ...prev, [profileKey]: THEME_PRESETS[id] }));
  const selectCustom = (name: string) =>
    updateSettings((prev) => {
      const preset = prev[presetsKey].find((item) => item.name === name);
      return preset
        ? { ...prev, [profileKey]: { ...preset.profile, customPresetName: name } }
        : prev;
    });
  const copy = (name: string) =>
    updateSettings((prev) => {
      if (!canCopyPreset(name, prev[presetsKey])) return prev;
      const snapshot: ThemeProfile = { ...prev[profileKey], presetId: 'custom' };
      delete snapshot.customPresetName;
      return {
        ...prev,
        [profileKey]: { ...snapshot, customPresetName: name },
        [presetsKey]: [...prev[presetsKey], { name, profile: snapshot }],
      };
    });
  const deleteSelected = () =>
    updateSettings((prev) => {
      const name = prev[profileKey].customPresetName;
      if (!name) return prev;
      return {
        ...prev,
        [profileKey]: THEME_PRESETS[group === 'light' ? 'day' : 'night'],
        [presetsKey]: prev[presetsKey].filter((preset) => preset.name !== name),
      };
    });
  return (
    <div class="settings-theme-presets">
      <div class="settings-field" role="group" aria-labelledby="settings-built-in-presets">
        <span id="settings-built-in-presets">{t('settings.presetsLabel')}</span>
        <div class="settings-preset-bar">
          {PRESETS[group].map(([id, label]) => (
            <button
              key={id}
              type="button"
              class={`nav-btn ${profile.presetId === id ? 'nav-btn-active' : ''}`}
              aria-pressed={profile.presetId === id}
              data-testid={`preset-${id}-btn`}
              onClick={() => selectBuiltIn(id)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
      <CustomPresetControls {...{ profile, presets, selectCustom, copy, deleteSelected }} />
      <PresetHint profile={profile} />
    </div>
  );
}

function PresetHint({ profile }: { profile: ThemeProfile }) {
  if (profile.presetId !== 'custom') {
    return <small class="muted">{t('settings.presetReadOnly')}</small>;
  }
  if (profile.customPresetName) return null;
  return <small class="muted">{t('settings.presetKeepUnnamed')}</small>;
}

function CustomPresetControls({
  profile,
  presets,
  selectCustom,
  copy,
  deleteSelected,
}: {
  profile: ThemeProfile;
  presets: CustomThemePreset[];
  selectCustom: (name: string) => void;
  copy: (name: string) => void;
  deleteSelected: () => void;
}) {
  const [copying, setCopying] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);
  const presetSelect = useRef<HTMLSelectElement>(null);
  const showCustom = profile.presetId === 'custom' || presets.length > 0;
  const atLimit = presets.length >= MAX_THEME_PRESETS;
  useLayoutEffect(() => setCopying(false), [profile.presetId, profile.customPresetName]);
  const closeCopy = () => {
    setCopying(false);
    (atLimit ? presetSelect : copyButton).current?.focus();
  };
  return (
    <>
      {showCustom && (
        <label class="settings-field">
          <span>{t('settings.customPresetsLabel')}</span>
          <select
            ref={presetSelect}
            class="select-control"
            data-testid="theme-preset-select"
            value={profile.customPresetName ?? ''}
            disabled={presets.length === 0}
            onChange={(event) => selectCustom(event.currentTarget.value)}
          >
            {!profile.customPresetName && (
              <option value="" disabled>
                {t(
                  profile.presetId === 'custom' ? 'settings.presetUnnamed' : 'settings.presetChoose'
                )}
              </option>
            )}
            {presets.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div class="settings-preset-bar">
        <button
          ref={copyButton}
          type="button"
          class="nav-btn"
          data-testid="theme-preset-copy"
          aria-expanded={copying}
          disabled={atLimit}
          onClick={() => (copying ? closeCopy() : setCopying(true))}
        >
          {t('settings.presetCopy')}
        </button>
        {profile.customPresetName && (
          <button
            type="button"
            class="nav-btn"
            data-testid="theme-preset-delete"
            onClick={() => {
              closeCopy();
              deleteSelected();
            }}
          >
            {t('settings.presetDelete')}
          </button>
        )}
      </div>
      {atLimit && (
        <small class="muted">{t('settings.presetLimit', { count: MAX_THEME_PRESETS })}</small>
      )}
      {copying && !atLimit && (
        <PresetCopyForm
          presets={presets}
          cancel={closeCopy}
          create={(name) => {
            if (presets.length + 1 === MAX_THEME_PRESETS) {
              setCopying(false);
              presetSelect.current?.focus();
            } else {
              closeCopy();
            }
            copy(name);
          }}
        />
      )}
    </>
  );
}

function canCopyPreset(name: string, presets: CustomThemePreset[]): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_PRESET_NAME &&
    presets.length < MAX_THEME_PRESETS &&
    !presets.some((preset) => preset.name.toLowerCase() === name.toLowerCase())
  );
}

function PresetCopyForm({
  presets,
  cancel,
  create,
}: {
  presets: CustomThemePreset[];
  cancel: () => void;
  create: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmedName = name.trim();
  const invalid = trimmedName !== '' && !canCopyPreset(trimmedName, presets);
  useLayoutEffect(() => inputRef.current?.focus(), []);
  return (
    <form
      class="settings-theme-presets"
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmedName && !invalid) create(trimmedName);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        cancel();
      }}
    >
      <label class="settings-field">
        <span>{t('settings.presetName')}</span>
        <input
          ref={inputRef}
          type="text"
          class="text-input"
          data-testid="theme-preset-name"
          value={name}
          maxLength={MAX_PRESET_NAME}
          aria-invalid={invalid}
          aria-describedby={invalid ? 'settings-preset-name-error' : undefined}
          onInput={(event) => setName(event.currentTarget.value)}
        />
      </label>
      {invalid && (
        <small class="muted" id="settings-preset-name-error" role="status">
          {t('settings.presetNameDuplicate')}
        </small>
      )}
      <div class="settings-preset-bar">
        <button
          type="submit"
          class="nav-btn"
          data-testid="theme-preset-create"
          disabled={!trimmedName || invalid}
        >
          {t('settings.presetCreate')}
        </button>
        <button type="button" class="nav-btn" onClick={cancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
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
            disabled={activeEditedProfile.presetId !== 'custom'}
            value={activeEditedProfile[entry.key]}
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              updateProfile({ [entry.key]: val });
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
          disabled={activeEditedProfile.presetId !== 'custom'}
          value={activeEditedProfile.backgroundAssetId ?? ''}
          onChange={(e) => {
            const val = (e.target as HTMLSelectElement).value;
            updateProfile({ backgroundAssetId: val || undefined });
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

      {activeEditedProfile.presetId === 'custom' && activeEditedProfile.backgroundAssetId && (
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
            onValue={(nextValue) => updateProfile({ backgroundOpacity: nextValue })}
          />
        </div>
      )}
    </div>
  );
}
