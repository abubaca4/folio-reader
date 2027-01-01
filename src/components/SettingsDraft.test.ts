import { expect, it } from 'vitest';
import { DEFAULT_READER_SETTINGS } from '@/storage/settingsStore';
import { MAX_THEME_PRESETS, THEME_PRESETS } from '@/styles/themePresets';
import type { CustomThemePreset, ThemeProfile } from '@/types/reader';
import { hasThemePresetConflict, mergeSettingsDraft } from './settings/SettingsEditor';

function preset(name: string, changes: Partial<ThemeProfile> = {}): CustomThemePreset {
  return { name, profile: { ...THEME_PRESETS.day, ...changes, presetId: 'custom' } };
}

it('merges preset edits and deletions with concurrent changes by name', () => {
  const paper = preset('Paper', { backgroundAssetId: 'texture' });
  const cream = preset('Cream');
  const lightProfile = { ...paper.profile, customPresetName: paper.name };
  const baseline = { ...DEFAULT_READER_SETTINGS, lightProfile, lightPresets: [paper, cream] };
  const edited = preset('Paper', { ...paper.profile, bgColor: '#eeeeee' });
  const draft = {
    ...baseline,
    lightPresets: [edited],
    lightProfile: { ...edited.profile, customPresetName: edited.name },
  };
  const blue = preset('Blue');
  const latest = {
    ...baseline,
    lightPresets: [preset('PAPER', { linkColor: '#cccccc' }), cream, blue],
    themeMode: 'dark' as const,
  };

  const merged = mergeSettingsDraft(baseline, draft, latest);
  expect(hasThemePresetConflict(baseline, draft, latest)).toBe(false);
  const expected = preset('PAPER', { bgColor: '#eeeeee', linkColor: '#cccccc' });
  expect(merged.lightPresets).toEqual([expected, blue]);
  expect(merged.lightProfile).toEqual({ ...expected.profile, customPresetName: 'PAPER' });
  expect(merged.themeMode).toBe('dark');
  expect(merged.darkPresets).toBe(baseline.darkPresets);
});

it('uses the latest named snapshot when the draft switches presets', () => {
  const paper = preset('Paper');
  const baseline = { ...DEFAULT_READER_SETTINGS, lightPresets: [paper] };
  const draft = { ...baseline, lightProfile: { ...paper.profile, customPresetName: paper.name } };
  const updated = preset('Paper', { bgColor: '#dedede' });
  const latest = { ...baseline, lightPresets: [updated] };

  expect(mergeSettingsDraft(baseline, draft, latest).lightProfile).toEqual({
    ...updated.profile,
    customPresetName: 'Paper',
  });

  const deleted = { ...baseline, lightPresets: [] };
  expect(mergeSettingsDraft(baseline, draft, deleted)).toBe(deleted);
});

it('keeps the original settings reference when preset edits are reverted', () => {
  const paper = preset('Paper');
  const lightProfile = { ...paper.profile, customPresetName: paper.name };
  const baseline = { ...DEFAULT_READER_SETTINGS, lightProfile, lightPresets: [paper] };
  const draft = {
    ...baseline,
    lightProfile: { ...lightProfile },
    lightPresets: [preset('Paper')],
  };
  expect(mergeSettingsDraft(baseline, draft, baseline)).toBe(baseline);
});

it('preserves edits to an unnamed profile when the saved selection changes', () => {
  const paper = preset('Paper');
  const lightProfile = { ...THEME_PRESETS.sepia, presetId: 'custom' as const };
  const baseline = { ...DEFAULT_READER_SETTINGS, lightProfile, lightPresets: [paper] };
  const draft = { ...baseline, lightProfile: { ...lightProfile, textColor: '#333333' } };
  const latest = {
    ...baseline,
    lightProfile: { ...paper.profile, customPresetName: paper.name },
  };
  const merged = mergeSettingsDraft(baseline, draft, latest);
  expect(merged.lightProfile).toEqual(draft.lightProfile);
  expect(merged.lightPresets).toBe(latest.lightPresets);
});

it('detects names added concurrently using trimmed, case-insensitive comparison within each mode', () => {
  const baseline = DEFAULT_READER_SETTINGS;
  const draft = { ...baseline, darkPresets: [preset('Paper')] };
  const latest = { ...baseline, darkPresets: [preset('  PAPER  ')] };
  expect(hasThemePresetConflict(baseline, draft, latest)).toBe(true);

  const otherMode = { ...baseline, lightPresets: latest.darkPresets };
  expect(hasThemePresetConflict(baseline, draft, otherMode)).toBe(false);
});

it('detects when distinct concurrent additions exceed the limit and accounts for deletions', () => {
  const presets = Array.from({ length: MAX_THEME_PRESETS - 1 }, (_, index) =>
    preset(`Copy ${index}`)
  );
  const baseline = { ...DEFAULT_READER_SETTINGS, lightPresets: presets };
  const local = preset('Local');
  const latest = { ...baseline, lightPresets: [...presets, preset('Remote')] };
  const draft = { ...baseline, lightPresets: [...presets, local] };
  expect(hasThemePresetConflict(baseline, draft, latest)).toBe(true);

  const withDeletion = { ...draft, lightPresets: [...presets.slice(1), local] };
  expect(hasThemePresetConflict(baseline, withDeletion, latest)).toBe(false);
});
