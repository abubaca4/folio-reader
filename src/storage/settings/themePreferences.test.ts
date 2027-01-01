import { beforeEach, expect, it } from 'vitest';
import {
  applyRemoteSyncedSettings,
  loadReaderSettings,
  loadSyncedSettings,
  resetAllSettingsToDefaults,
  saveReaderSettings,
} from '@/storage/settingsStore';
import { MAX_PRESET_NAME, MAX_THEME_PRESETS, THEME_PRESETS } from '@/styles/themePresets';
import type { ThemeProfile } from '@/types/reader';

const paper = {
  ...THEME_PRESETS.sepia,
  presetId: 'custom',
  backgroundAssetId: 'texture',
  backgroundOpacity: 0.4,
} satisfies ThemeProfile;

beforeEach(resetAllSettingsToDefaults);

it('round trips the light and dark collections in synced settings', () => {
  const lightPresets = [{ name: 'Paper', profile: paper }];
  const darkPresets = [
    { name: 'Paper', profile: { ...THEME_PRESETS.amoled, presetId: 'custom' as const } },
  ];
  saveReaderSettings({
    ...loadReaderSettings(),
    lightPresets,
    darkPresets,
    lightProfile: { ...THEME_PRESETS.day, presetId: 'custom', customPresetName: '  paper  ' },
  });

  const stored = JSON.parse(JSON.stringify(loadSyncedSettings())) as ReturnType<
    typeof loadSyncedSettings
  >;
  resetAllSettingsToDefaults();
  const pulled = applyRemoteSyncedSettings(stored);
  expect(pulled.lightPresets).toEqual(lightPresets);
  expect(pulled.darkPresets).toEqual(darkPresets);
  expect(pulled.lightProfile).toEqual({ ...paper, customPresetName: 'Paper' });
  expect(loadReaderSettings().lightProfile).toEqual(pulled.lightProfile);
  expect(pulled.darkProfile).toEqual(THEME_PRESETS.night);
});

it('preserves legacy customizations and named collections on settings from older clients', () => {
  applyRemoteSyncedSettings({ lightPresets: [{ name: 'Paper', profile: paper }] });
  const lightProfile = { ...THEME_PRESETS.day, backgroundAssetId: 'old-texture' };
  const darkProfile = { ...THEME_PRESETS.amoled, textColor: '#ffffff' };
  const pulled = applyRemoteSyncedSettings({ lightProfile, darkProfile });

  expect(pulled.lightPresets).toHaveLength(1);
  expect(pulled.lightProfile).toEqual({ ...lightProfile, presetId: 'custom' });
  expect(pulled.darkProfile).toEqual({ ...darkProfile, presetId: 'custom' });
});

it('clears stale associations and backgrounds on remote switches and deletions', () => {
  const lightProfile = { ...paper, customPresetName: 'Paper' };
  const lightPresets = [{ name: 'Paper', profile: paper }];
  applyRemoteSyncedSettings({ lightProfile, lightPresets });

  const switched = applyRemoteSyncedSettings({ lightProfile: THEME_PRESETS.sepia });
  expect(switched.lightProfile).toEqual(THEME_PRESETS.sepia);
  expect(switched.lightPresets).toEqual(lightPresets);

  const unnamed = { ...THEME_PRESETS.day, presetId: 'custom' as const, textColor: '#555555' };
  applyRemoteSyncedSettings({ lightProfile });
  expect(applyRemoteSyncedSettings({ lightProfile: unnamed }).lightProfile).toEqual(unnamed);

  applyRemoteSyncedSettings({ lightProfile });
  const removed = applyRemoteSyncedSettings({ lightPresets: [] });
  expect(removed.lightProfile).toEqual(THEME_PRESETS.day);
  expect(removed.lightPresets).toEqual([]);
});

it('normalizes names and ignores malformed or duplicate preset entries', () => {
  const normalized = applyRemoteSyncedSettings({
    lightProfile: { ...paper, customPresetName: 'paper' },
    lightPresets: [
      null as never,
      { name: '    ', profile: paper },
      { name: 'Long'.repeat(MAX_PRESET_NAME), profile: paper },
      { name: 'Invalid', profile: [] as never },
      { name: '  Paper  ', profile: { ...paper, customPresetName: 'Other' } },
      { name: 'PAPER', profile: THEME_PRESETS.day },
      ...Array.from({ length: MAX_THEME_PRESETS }, (_, i) => ({
        name: `Preset ${i + 1}`,
        profile: paper,
      })),
    ],
  });

  expect(normalized.lightPresets).toHaveLength(MAX_THEME_PRESETS);
  expect(normalized.lightPresets[0]).toEqual({ name: 'Paper', profile: paper });
  expect(normalized.lightPresets.slice(1).map(({ name }) => name)).toEqual(
    Array.from({ length: MAX_THEME_PRESETS - 1 }, (_, i) => `Preset ${i + 1}`)
  );
  expect(normalized.lightProfile).toEqual({ ...paper, customPresetName: 'Paper' });
});
