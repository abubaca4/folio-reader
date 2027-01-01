import { useLayoutEffect, useState } from 'preact/hooks';
import type { LanguagePreference, useI18n } from '@/i18n';
import { loadSavedZipCodepage, saveZipCodepage } from '@/parsers/import/zipCodepage';
import type { ZipCodepage } from '@/types/book';
import type { DeviceLocalSettings, ReaderSettings } from '@/types/reader';
import { hasThemePresetConflict, mergeSettingsDraft } from './SettingsEditor';
import type { SettingsGroup, SettingsInlineGroup } from './SettingsMenu';

type SettingsDraftGroup = SettingsGroup | SettingsInlineGroup;

const GROUPS_WITHOUT_DRAFTS = new Set<SettingsDraftGroup | null>([
  null,
  'typographyReset',
  'assets',
  'service',
  'shortcuts',
]);

export type SettingsUpdater = (updater: (previous: ReaderSettings) => ReaderSettings) => void;
export type DeviceSettingsUpdater = (
  updater: (previous: DeviceLocalSettings) => DeviceLocalSettings
) => void;

export interface SettingsConfirmation {
  title: string;
  message: string;
  label: string;
  apply: () => void;
}

function useZipCodepageDraft(group: SettingsDraftGroup | null) {
  const [draft, setDraft] = useState<ZipCodepage | null>(null);
  const saved = group === 'parser' ? loadSavedZipCodepage() : 'auto';
  const hasChanges = group === 'parser' && draft !== null && draft !== saved;
  useLayoutEffect(() => setDraft(null), [group]);
  return {
    value: draft ?? saved,
    setDraft,
    hasChanges,
    apply() {
      if (hasChanges) saveZipCodepage(draft);
    },
  };
}

export function useSettingsDraft(
  group: SettingsDraftGroup | null,
  closeGroup: () => void,
  [savedSettings, persistSettings]: [ReaderSettings, SettingsUpdater],
  [savedDeviceSettings, persistDeviceSettings]: [DeviceLocalSettings, DeviceSettingsUpdater],
  { preference, setPreference }: Pick<ReturnType<typeof useI18n>, 'preference' | 'setPreference'>
) {
  const draftGroup = GROUPS_WITHOUT_DRAFTS.has(group) ? null : group;
  const [draft, setDraft] = useState<{
    group: SettingsDraftGroup;
    baseline: ReaderSettings;
    current: ReaderSettings;
  } | null>(null);
  const [draftLanguage, setDraftLanguage] = useState<LanguagePreference | null>(null);
  const zipCodepage = useZipCodepageDraft(draftGroup);
  const activeDraft = draft?.group === draftGroup ? draft : null;
  const settings = activeDraft?.current ?? savedSettings;
  const deviceSettings = activeDraft?.current ?? savedDeviceSettings;
  const hasSettingChanges = Boolean(
    activeDraft &&
    mergeSettingsDraft(activeDraft.baseline, activeDraft.current, activeDraft.baseline) !==
      activeDraft.baseline
  );
  const hasLanguageChanges =
    draftGroup === 'language' && draftLanguage !== null && draftLanguage !== preference;
  const presetConflict =
    !!activeDraft &&
    hasThemePresetConflict(activeDraft.baseline, activeDraft.current, savedSettings);
  const resetDraft = () => {
    setDraft(null);
    setDraftLanguage(null);
  };
  useLayoutEffect(resetDraft, [draftGroup]);
  const updateSettings = (updater: (previous: ReaderSettings) => ReaderSettings) => {
    if (!draftGroup) {
      persistSettings(updater);
      return;
    }
    setDraft((previous) => {
      const base =
        previous?.group === draftGroup
          ? previous
          : {
              group: draftGroup,
              baseline: savedSettings,
              current: savedSettings,
            };
      return { ...base, current: updater(base.current) };
    });
  };
  const updateDeviceSettings = (
    updater: (previous: DeviceLocalSettings) => DeviceLocalSettings
  ) => {
    if (!draftGroup) persistDeviceSettings(updater);
    else updateSettings((previous) => ({ ...previous, ...updater(previous) }));
  };
  const cancelDraft = () => {
    if (draftGroup === 'cache' || draftGroup === 'language') resetDraft();
    else closeGroup();
  };
  const applyDraft = () => {
    if (presetConflict) return;
    if (activeDraft && hasSettingChanges) {
      let blocked = false;
      persistSettings((latest) => {
        blocked = hasThemePresetConflict(activeDraft.baseline, activeDraft.current, latest);
        return blocked
          ? latest
          : mergeSettingsDraft(activeDraft.baseline, activeDraft.current, latest);
      });
      if (blocked) return;
    }
    if (hasLanguageChanges) setPreference(draftLanguage);
    zipCodepage.apply();
    cancelDraft();
  };
  return {
    draftGroup,
    settings,
    deviceSettings,
    updateSettings,
    updateDeviceSettings,
    language: draftLanguage ?? preference,
    setDraftLanguage,
    zipCodepage: zipCodepage.value,
    setDraftZipCodepage: zipCodepage.setDraft,
    hasChanges: hasSettingChanges || hasLanguageChanges || zipCodepage.hasChanges,
    presetConflict,
    applyDraft,
    cancelDraft,
  };
}
