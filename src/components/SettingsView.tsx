import { useEffect, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CustomAssetsSection,
  useCustomAssetList,
  useCustomAssetUpdates,
} from '@/components/settings/CustomAssetsSection';
import { DeviceSettingsSection } from '@/components/settings/DeviceSettingsSection';
import {
  GeneralSettingsSection,
  usePageCountDraft,
} from '@/components/settings/GeneralSettingsSection';
import { ParserSettingsFields } from '@/components/settings/ParserSettingsFields';
import { ReaderInteractionsSection } from '@/components/settings/ReaderInteractionsSection';
import { readingModeLabels } from '@/components/settings/ReaderSettingsFields';
import { SettingsPreview } from '@/components/settings/SettingsEditor';
import { type SettingsGroup, useSettingsMenu } from '@/components/settings/SettingsMenu';
import { ShortcutsSection } from '@/components/settings/ShortcutsSection';
import { ThemeProfilesSection } from '@/components/settings/ThemeProfilesSection';
import { TypographySettingsSection } from '@/components/settings/TypographySettingsSection';
import {
  type SettingsConfirmation,
  useSettingsDraft,
} from '@/components/settings/useSettingsDraft';
import { t, useI18n } from '@/i18n';
import { useDeviceSettings, useReaderSettings } from '@/storage';
import {
  DESKTOP_READER_MIN_WIDTH_PX,
  getReaderViewportWidth,
  resolveReaderFontSizes,
} from '@/styles/themePresets';
import type { FontStyleSettings, ReaderSettings } from '@/types/reader';
import { formatBytes } from '@/utils/formatBytes';

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

function fontSummary(font: FontStyleSettings, size: number) {
  return `${font.fontFamily.split(',')[0]?.replaceAll('"', '')} · ${size} px · ${font.lineHeight}`;
}

function previewTheme(group: SettingsGroup, settings: ReaderSettings) {
  if (group === 'dark') return settings.darkProfile;
  if (group === 'light') return settings.lightProfile;
  const dark =
    settings.themeMode === 'dark' ||
    (settings.themeMode === 'auto' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  return dark ? settings.darkProfile : settings.lightProfile;
}

export function SettingsView() {
  const language = useI18n();
  const reader = useReaderSettings();
  const device = useDeviceSettings();
  const [savedSettings] = reader;
  const [savedDeviceSettings] = device;
  const assets = useCustomAssetList();
  const [pendingDestructiveChange, setPendingDestructiveChange] =
    useState<SettingsConfirmation | null>(null);
  const [viewportWidth, setViewportWidth] = useState(getReaderViewportWidth);
  const isMobileSettings = viewportWidth < DESKTOP_READER_MIN_WIDTH_PX;
  const savedSizes = resolveReaderFontSizes(savedDeviceSettings, viewportWidth);
  const { group, menu, sidebar, closeGroup } = useSettingsMenu(
    isMobileSettings,
    {
      body: fontSummary(savedSettings.typography.body, savedSizes.body.size),
      heading: fontSummary(savedSettings.typography.heading, savedSizes.heading.size),
      status: fontSummary(savedSettings.typography.statusAndNotes, savedSizes.status.size),
      margins: `${savedDeviceSettings.marginHorizontalPx} × ${savedDeviceSettings.marginVerticalPx} px`,
      themeMode: t(`theme.${savedSettings.themeMode}`),
      reading: t(readingModeLabels[savedSettings.readingMode]),
      cache: formatBytes(assets.storageBreakdown.bookCacheBytes),
      language: t(`language.${language.preference}`),
    },
    APP_VERSION
  );
  const draft = useSettingsDraft(group, closeGroup, reader, device, language);
  const pageCountDraft = usePageCountDraft(draft.settings, draft.updateSettings);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setViewportWidth(getReaderViewportWidth());
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useCustomAssetUpdates(assets.refreshCustomAssets);

  return (
    <div
      class={`settings-layout${isMobileSettings ? ' settings-layout-mobile' : ''}`}
      data-testid="settings-view"
    >
      {sidebar}
      <div class="settings-panel">
        {menu}
        {draft.draftGroup && (
          <SettingsPreview
            key={draft.draftGroup}
            group={draft.draftGroup}
            settings={draft.settings}
            theme={previewTheme(draft.draftGroup, draft.settings)}
            viewportWidth={viewportWidth}
          />
        )}
        <SettingsSections
          mobile={isMobileSettings}
          {...{ group, viewportWidth, draft, assets, pageCountDraft, setPendingDestructiveChange }}
        />
        {draft.draftGroup && (
          <DraftActions
            hasChanges={draft.hasChanges}
            onApply={draft.applyDraft}
            onCancel={closeGroup}
          />
        )}
      </div>
      {pendingDestructiveChange && (
        <ConfirmDialog
          title={pendingDestructiveChange.title}
          message={pendingDestructiveChange.message}
          confirmLabel={pendingDestructiveChange.label}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setPendingDestructiveChange(null)}
          onConfirm={() => {
            setPendingDestructiveChange(null);
            pendingDestructiveChange.apply();
          }}
        />
      )}
    </div>
  );
}

function SettingsSections({
  group,
  mobile,
  viewportWidth,
  draft,
  assets,
  pageCountDraft,
  setPendingDestructiveChange,
}: {
  group: SettingsGroup | null;
  mobile: boolean;
  viewportWidth: number;
  draft: ReturnType<typeof useSettingsDraft>;
  assets: ReturnType<typeof useCustomAssetList>;
  pageCountDraft: ReturnType<typeof usePageCountDraft>;
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void;
}) {
  const {
    settings,
    updateSettings,
    deviceSettings,
    updateDeviceSettings,
    language,
    setDraftLanguage,
  } = draft;
  const { storageBreakdown, refreshCustomAssets, customFonts, customBgs } = assets;
  return (
    <>
      <GeneralSettingsSection
        onLanguageChange={setDraftLanguage}
        {...{ group, language, settings, updateSettings, pageCountDraft }}
      />
      <TypographySettingsSection
        {...{
          group,
          mobile,
          viewportWidth,
          customFonts,
          settings,
          deviceSettings,
          updateSettings,
          updateDeviceSettings,
          setPendingDestructiveChange,
        }}
      />
      <ThemeProfilesSection {...{ group, mobile, settings, updateSettings, customBgs }} />
      <DeviceSettingsSection
        {...{
          group,
          mobile,
          viewportWidth,
          deviceSettings,
          updateDeviceSettings,
          storageBreakdown,
          refreshCustomAssets,
        }}
      />
      <CustomAssetsSection
        active={group === 'assets'}
        {...{ assets, updateSettings, setPendingDestructiveChange }}
      />
      <ReaderInteractionsSection
        {...{ group, settings, updateSettings, setPendingDestructiveChange }}
      />
      {group === 'shortcuts' && <ShortcutsSection mobile={mobile} />}
      {group === 'parser' && (
        <section class="card" data-testid="parser-settings-section">
          <ParserSettingsFields
            deviceSettings={deviceSettings}
            updateDeviceSettings={updateDeviceSettings}
            zipCodepage={draft.zipCodepage}
            onChangeZipCodepage={draft.setDraftZipCodepage}
          />
        </section>
      )}
    </>
  );
}

function DraftActions({
  hasChanges,
  onApply,
  onCancel,
}: {
  hasChanges: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  return (
    <div class="settings-draft-actions">
      <button type="button" class="nav-btn" data-testid="settings-draft-cancel" onClick={onCancel}>
        {t('common.cancel')}
      </button>
      <button
        type="button"
        class="primary-btn"
        data-testid="settings-draft-apply"
        disabled={!hasChanges}
        onClick={onApply}
      >
        {t('settings.mobileApply')}
      </button>
    </div>
  );
}
