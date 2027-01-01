import { useEffect, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CustomAssetsSection,
  useCustomAssetList,
  useCustomAssetUpdates,
} from '@/components/settings/CustomAssetsSection';
import {
  CacheLimitField,
  DeviceSettingsSection,
} from '@/components/settings/DeviceSettingsSection';
import {
  GeneralSettingsSection,
  LanguageField,
  usePageCountDraft,
} from '@/components/settings/GeneralSettingsSection';
import { ParserSettingsFields } from '@/components/settings/ParserSettingsFields';
import { ReaderInteractionsSection } from '@/components/settings/ReaderInteractionsSection';
import { readingModeLabels } from '@/components/settings/ReaderSettingsFields';
import { SettingsPreview } from '@/components/settings/SettingsEditor';
import {
  type SettingsGroup,
  type SettingsInlineGroup,
  useSettingsMenu,
} from '@/components/settings/SettingsMenu';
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
  const { group, inlineGroup, menu, sidebar, closeGroup } = useSettingsMenu(
    isMobileSettings,
    {
      body: fontSummary(savedSettings.typography.body, savedSizes.body.size),
      heading: fontSummary(savedSettings.typography.heading, savedSizes.heading.size),
      status: fontSummary(savedSettings.typography.statusAndNotes, savedSizes.status.size),
      margins: `${savedDeviceSettings.marginHorizontalPx} × ${savedDeviceSettings.marginVerticalPx} px`,
      themeMode: t(`theme.${savedSettings.themeMode}`),
      reading: t(readingModeLabels[savedSettings.readingMode]),
      cache: formatBytes(assets.storageBreakdown.bookCacheBytes),
    },
    APP_VERSION
  );
  const draft = useSettingsDraft(group ?? inlineGroup, closeGroup, reader, device, language);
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
        {menu(
          inlineGroup && (
            <InlineSettings group={inlineGroup} mobile={isMobileSettings} draft={draft} />
          )
        )}
        {group && draft.draftGroup && (
          <SettingsPreview
            key={group}
            group={group}
            settings={draft.settings}
            theme={previewTheme(group, draft.settings)}
            viewportWidth={viewportWidth}
          />
        )}
        <SettingsSections
          mobile={isMobileSettings}
          {...{ group, viewportWidth, draft, assets, pageCountDraft, setPendingDestructiveChange }}
        />
        {group && draft.draftGroup && (
          <DraftActions
            hasChanges={draft.hasChanges}
            presetConflict={draft.presetConflict}
            onApply={draft.applyDraft}
            onCancel={draft.cancelDraft}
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

function InlineSettings({
  group,
  mobile,
  draft,
}: {
  group: SettingsInlineGroup;
  mobile: boolean;
  draft: ReturnType<typeof useSettingsDraft>;
}) {
  const selectRef = useRef<HTMLSelectElement>(null);
  const { hasChanges, applyDraft, cancelDraft, deviceSettings, updateDeviceSettings } = draft;

  useEffect(() => {
    if (mobile || !hasChanges) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      cancelDraft();
      selectRef.current?.focus();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [mobile, hasChanges, cancelDraft]);

  return (
    <>
      <div class="settings-section-grid">
        {group === 'language' ? (
          <LanguageField
            language={draft.language}
            onLanguageChange={draft.setDraftLanguage}
            selectRef={selectRef}
          />
        ) : (
          <CacheLimitField {...{ deviceSettings, updateDeviceSettings, selectRef }} />
        )}
      </div>
      {hasChanges && (
        <DraftActions
          hasChanges={hasChanges}
          onApply={() => {
            applyDraft();
            selectRef.current?.focus();
          }}
          onCancel={() => {
            cancelDraft();
            selectRef.current?.focus();
          }}
        />
      )}
    </>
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
  const { settings, updateSettings, deviceSettings, updateDeviceSettings } = draft;
  const { storageBreakdown, refreshCustomAssets, customFonts, customBgs } = assets;
  return (
    <>
      <GeneralSettingsSection {...{ group, settings, updateSettings, pageCountDraft }} />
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
        lightEditable={settings.lightProfile.presetId === 'custom'}
        darkEditable={settings.darkProfile.presetId === 'custom'}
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
  presetConflict,
  onApply,
  onCancel,
}: {
  hasChanges: boolean;
  presetConflict?: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  return (
    <div class="settings-draft-actions">
      {presetConflict && (
        <div class="error-banner" role="alert" data-testid="settings-preset-conflict">
          {t('settings.presetConflict')}
        </div>
      )}
      <button type="button" class="nav-btn" data-testid="settings-draft-cancel" onClick={onCancel}>
        {t('common.cancel')}
      </button>
      <button
        type="button"
        class="primary-btn"
        data-testid="settings-draft-apply"
        disabled={!hasChanges || presetConflict}
        onClick={onApply}
      >
        {t('settings.mobileApply')}
      </button>
    </div>
  );
}
