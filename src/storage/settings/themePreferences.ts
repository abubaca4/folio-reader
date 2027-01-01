import {
  MAX_PRESET_NAME,
  MAX_THEME_PRESETS,
  resolveNamedThemeProfile,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type { CustomThemePreset, ThemeProfile } from '@/types/reader';

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value : fallback;
}

function sanitizeProfile(raw: Partial<ThemeProfile>, fallback: ThemeProfile): ThemeProfile {
  return {
    presetId: 'custom',
    appBgColor: nonEmptyString(raw.appBgColor, fallback.appBgColor),
    bgColor: nonEmptyString(raw.bgColor, fallback.bgColor),
    surfaceElevated: nonEmptyString(raw.surfaceElevated, fallback.surfaceElevated),
    borderColor: nonEmptyString(raw.borderColor, fallback.borderColor),
    textColor: nonEmptyString(raw.textColor, fallback.textColor),
    mutedColor: nonEmptyString(raw.mutedColor, fallback.mutedColor),
    linkColor: nonEmptyString(raw.linkColor, fallback.linkColor),
    statusBgColor: nonEmptyString(raw.statusBgColor, fallback.statusBgColor),
    statusTextColor: nonEmptyString(raw.statusTextColor, fallback.statusTextColor),
    backgroundAssetId:
      typeof raw.backgroundAssetId === 'string' && raw.backgroundAssetId
        ? raw.backgroundAssetId
        : undefined,
    backgroundOpacity:
      typeof raw.backgroundOpacity === 'number' && Number.isFinite(raw.backgroundOpacity)
        ? Math.max(0.05, Math.min(0.75, raw.backgroundOpacity))
        : fallback.backgroundOpacity,
  };
}

function sanitizePresetList(
  raw: CustomThemePreset[] | undefined,
  fallback: ThemeProfile
): CustomThemePreset[] {
  const presets: CustomThemePreset[] = [];
  if (!Array.isArray(raw)) return presets;
  const names = new Set<string>();
  for (const entry of raw) {
    if (typeof entry?.name !== 'string' || !entry.profile) continue;
    if (typeof entry.profile !== 'object' || Array.isArray(entry.profile)) continue;
    const name = entry.name.trim();
    const key = name.toLowerCase();
    if (!name || name.length > MAX_PRESET_NAME || names.has(key)) continue;
    names.add(key);
    presets.push({ name, profile: sanitizeProfile(entry.profile, fallback) });
    if (presets.length === MAX_THEME_PRESETS) break;
  }
  return presets;
}

function sanitizeActiveProfile(
  raw: Partial<ThemeProfile> | undefined,
  presets: CustomThemePreset[],
  defaultId: 'day' | 'night'
): ThemeProfile {
  const fallback = THEME_PRESETS[defaultId];
  if (!raw) return { ...fallback };
  const id = raw.presetId;
  if (id === 'custom') {
    const profile = sanitizeProfile(raw, fallback);
    const name = typeof raw.customPresetName === 'string' ? raw.customPresetName.trim() : '';
    return name
      ? resolveNamedThemeProfile({ ...profile, customPresetName: name }, presets, { ...fallback })
      : profile;
  }
  const builtIn =
    typeof id === 'string' && Object.hasOwn(THEME_PRESETS, id) ? THEME_PRESETS[id] : fallback;
  const profile = sanitizeProfile(raw, builtIn);
  const modeMatches = defaultId === 'day' ? ['day', 'sepia'] : ['night', 'amoled'];
  if (
    modeMatches.includes(builtIn.presetId) &&
    !profile.backgroundAssetId &&
    Object.entries({ ...builtIn, presetId: 'custom' }).every(
      ([key, value]) => value === profile[key as keyof ThemeProfile]
    )
  ) {
    return { ...builtIn };
  }
  return profile;
}

export function sanitizeThemePreferences(
  rawProfile: ThemeProfile | undefined,
  rawPresets: CustomThemePreset[] | undefined,
  defaultId: 'day' | 'night'
) {
  const presets = sanitizePresetList(rawPresets, THEME_PRESETS[defaultId]);
  return { profile: sanitizeActiveProfile(rawProfile, presets, defaultId), presets };
}
