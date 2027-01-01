import type { ReaderSettings, ThemeProfile } from '@/types/reader';

type ThemeProfileMode = 'light' | 'dark';
export type ThemeProfileChanges = Partial<Omit<ThemeProfile, 'presetId' | 'customPresetName'>>;

export function updateCustomThemeProfile(
  settings: ReaderSettings,
  mode: ThemeProfileMode,
  changes: ThemeProfileChanges
): ReaderSettings {
  const profileKey = `${mode}Profile` as const;
  const presetsKey = `${mode}Presets` as const;
  const active = settings[profileKey];
  if (active.presetId !== 'custom') return settings;
  const profile = { ...active, ...changes };
  const name = profile.customPresetName;
  if (!name) return { ...settings, [profileKey]: profile };

  const snapshot = { ...profile };
  delete snapshot.customPresetName;
  return {
    ...settings,
    [profileKey]: profile,
    [presetsKey]: settings[presetsKey].map((preset) =>
      preset.name === name ? { ...preset, profile: snapshot } : preset
    ),
  };
}

export function removeThemeBackground(settings: ReaderSettings, assetId: string): ReaderSettings {
  const clear = (profile: ThemeProfile) =>
    profile.backgroundAssetId === assetId ? { ...profile, backgroundAssetId: undefined } : profile;
  let next = settings;
  for (const mode of ['light', 'dark'] as const) {
    const profileKey = `${mode}Profile` as const;
    const presetsKey = `${mode}Presets` as const;
    const profile = clear(settings[profileKey]);
    const presets = settings[presetsKey].map((preset) => {
      const updatedProfile = clear(preset.profile);
      return updatedProfile === preset.profile ? preset : { ...preset, profile: updatedProfile };
    });
    if (profile !== settings[profileKey] || presets.some((p, i) => p !== settings[presetsKey][i])) {
      next = { ...next, [profileKey]: profile, [presetsKey]: presets };
    }
  }
  return next;
}
