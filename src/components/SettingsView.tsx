import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  mergeSettingsDraft,
  MobileSettingsPreview,
  SettingsRange,
} from '@/components/MobileSettingsEditor';
import { type MobileSettingsGroup, useMobileSettingsMenu } from '@/components/MobileSettingsMenu';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { type LanguagePreference, useI18n } from '@/i18n';
import { getPlatform } from '@/platform';
import { isTauri } from '@/platform/env';
import { clampColumnWidthPx } from '@/reader/scrollChrome';
import { createWakeLockController } from '@/reader/wakeLock';
import {
  CacheManager,
  CHARS_PER_PAGE_STEP,
  clampCharsPerPage,
  CUSTOM_ASSET_SYNC_MAX_BYTES,
  DEFAULT_DEVICE_SETTINGS,
  DEFAULT_TAP_ZONES,
  deleteCustomAsset,
  importCustomBackgroundFile,
  importCustomFontFile,
  listCustomAssets,
  MAX_CHARS_PER_PAGE,
  MIN_CHARS_PER_PAGE,
  notifyCustomAssetsChanged,
  type StorageBreakdown,
  subscribeCoverThumbnailsUpdated,
  subscribeCustomAssetsChanged,
  unregisterFontAssetFromBrowser,
  useDeviceSettings,
  useReaderSettings,
} from '@/storage';
import { formatBytes } from '@/utils/formatBytes';
import { CloudSyncEngine, getCloudSyncEngine, subscribeSyncUpdated } from '@/sync';
import {
  BUILTIN_FONT_OPTIONS,
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  DESKTOP_READER_MIN_WIDTH_PX,
  getReaderViewportWidth,
  resolveReaderFontSizes,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type {
  CacheLimitPreset,
  CustomAssetRecord,
  DeviceLocalSettings,
  ReaderSettings,
  FontStyleSettings,
  ReadingMode,
  TapZoneAction,
  TapZoneKey,
  ThemeMode,
  ThemePresetId,
  ThemeProfile,
} from '@/types/reader';

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

export const SETTINGS_CARD_IDS = [
  'general',
  'typography',
  'themeProfiles',
  'device',
  'customAssets',
  'reader',
] as const;

export type SettingsCardId = (typeof SETTINGS_CARD_IDS)[number];

export interface BalancedSettingsColumns {
  left: SettingsCardId[];
  right: SettingsCardId[];
  leftHeight: number;
  rightHeight: number;
}

const SETTINGS_COLUMN_GAP_PX = 16;

/**
 * Greedily distributes Settings cards across two columns to minimize column height skew
 * while keeping the General card anchored at the top of the left column.
 */
export function balanceSettingsColumns(
  ids: readonly SettingsCardId[],
  heights: Readonly<Partial<Record<SettingsCardId, number>>>,
  pinnedFirstLeftId: SettingsCardId = 'general',
  gapPx = SETTINGS_COLUMN_GAP_PX
): BalancedSettingsColumns {
  const left: SettingsCardId[] = [];
  const right: SettingsCardId[] = [];
  let leftHeight = 0;
  let rightHeight = 0;

  const place = (col: 'left' | 'right', id: SettingsCardId, h: number) => {
    const safeH = Math.max(0, Number.isFinite(h) ? h : 0);
    if (col === 'left') {
      leftHeight += (left.length > 0 ? gapPx : 0) + safeH;
      left.push(id);
    } else {
      rightHeight += (right.length > 0 ? gapPx : 0) + safeH;
      right.push(id);
    }
  };

  if (ids.includes(pinnedFirstLeftId)) {
    place('left', pinnedFirstLeftId, heights[pinnedFirstLeftId] ?? 0);
  }

  for (const id of ids) {
    if (id === pinnedFirstLeftId) continue;
    const targetCol = leftHeight <= rightHeight ? 'left' : 'right';
    place(targetCol, id, heights[id] ?? 0);
  }

  return { left, right, leftHeight, rightHeight };
}

const TAP_ZONE_KEYS: TapZoneKey[] = [
  'topLeft',
  'topCenter',
  'topRight',
  'middleLeft',
  'middleCenter',
  'middleRight',
  'bottomLeft',
  'bottomCenter',
  'bottomRight',
];

const TAP_ACTIONS: TapZoneAction[] = [
  'prevPage',
  'nextPage',
  'navBack',
  'toggleChrome',
  'toc',
  'search',
  'bookmark',
  'none',
];

function FontGroupEditor({
  title,
  testIdPrefix,
  mobile,
  value,
  minSize,
  maxSize,
  customFonts,
  onChange,
  sizeLabelKey,
  onSizeChange,
}: {
  title: string;
  testIdPrefix: string;
  mobile: boolean;
  value: FontStyleSettings;
  minSize: number;
  maxSize: number;
  customFonts: CustomAssetRecord[];
  onChange: (next: FontStyleSettings) => void;
  sizeLabelKey: 'settings.mobileFontSizePx' | 'settings.desktopFontSizePx';
  onSizeChange: (sizePx: number) => void;
}) {
  const { t } = useI18n();

  return (
    <div class="font-style-card" data-testid={`${testIdPrefix}-font-card`}>
      <strong>{title}</strong>

      <div class="settings-section-grid">
        <label class="settings-field">
          <span>{t('settings.fontFamily')}</span>
          <select
            class="select-control"
            data-testid={`${testIdPrefix}-font-family`}
            value={value.fontFamily}
            onChange={(e) =>
              onChange({ ...value, fontFamily: (e.target as HTMLSelectElement).value })
            }
          >
            {BUILTIN_FONT_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.cssValue}>
                {t(opt.labelKey)}
              </option>
            ))}
            {customFonts.map((cf) => (
              <option key={cf.id} value={`"${cf.name}", serif`}>
                {cf.name}
              </option>
            ))}
          </select>
        </label>

        <div class="settings-field">
          <span id={`${testIdPrefix}-size-label`}>{t(sizeLabelKey, { value: value.sizePx })}</span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-size-label`}
            min={minSize}
            max={maxSize}
            step={1}
            data-testid={`${testIdPrefix}-font-size`}
            value={value.sizePx}
            onValue={(nextValue) => onSizeChange(nextValue)}
          />
        </div>

        <div class="settings-field">
          <span id={`${testIdPrefix}-line-height-label`}>
            {t('settings.lineHeight', { value: value.lineHeight.toFixed(2) })}
          </span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-line-height-label`}
            min={1.0}
            max={2.2}
            step={0.05}
            data-testid={`${testIdPrefix}-line-height`}
            value={value.lineHeight}
            onValue={(nextValue) => onChange({ ...value, lineHeight: nextValue })}
          />
        </div>

        <div class="settings-field">
          <span id={`${testIdPrefix}-letter-spacing-label`}>
            {t('settings.letterSpacing', { value: value.letterSpacingEm.toFixed(2) })}
          </span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-letter-spacing-label`}
            min={-0.04}
            max={0.2}
            step={0.01}
            value={value.letterSpacingEm}
            onValue={(nextValue) =>
              onChange({
                ...value,
                letterSpacingEm: nextValue,
              })
            }
          />
        </div>
      </div>

      <div class="settings-inline-controls">
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={value.bold}
            onChange={(e) => onChange({ ...value, bold: (e.target as HTMLInputElement).checked })}
          />
          <span>{t('settings.fontBold')}</span>
        </label>
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={value.italic}
            onChange={(e) => onChange({ ...value, italic: (e.target as HTMLInputElement).checked })}
          />
          <span>{t('settings.fontItalic')}</span>
        </label>
      </div>
    </div>
  );
}

export function SettingsView() {
  const { t, preference, setPreference } = useI18n();
  const [savedSettings, persistSettings] = useReaderSettings();
  const [savedDeviceSettings, persistDeviceSettings] = useDeviceSettings();

  const [desktopEditingProfile, setEditingProfile] = useState<'light' | 'dark'>(() =>
    savedSettings.themeMode === 'dark' ? 'dark' : 'light'
  );
  const [customFonts, setCustomFonts] = useState<CustomAssetRecord[]>([]);
  const [customBgs, setCustomBgs] = useState<CustomAssetRecord[]>([]);
  const [assetError, setAssetError] = useState<string | null>(null);
  const [assetSyncNotice, setAssetSyncNotice] = useState<string | null>(null);
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown>({
    bookCount: 0,
    pinnedBookCount: 0,
    unpinnedBookCount: 0,
    bookCacheBytes: 0,
    unpinnedBookCacheBytes: 0,
    readingStatesCount: 0,
    readingStatesBytes: 0,
    customAssetsCount: 0,
    customAssetsBytes: 0,
    coverThumbnailsCount: 0,
    coverThumbnailsBytes: 0,
    appShellBytes: 0,
    totalBrowserUsageBytes: 0,
    quotaBytes: 0,
    availableBytes: 0,
    persisted: false,
  });
  const [showResetServiceConfirm, setShowResetServiceConfirm] = useState(false);
  const [pendingDestructiveChange, setPendingDestructiveChange] = useState<{
    title: string;
    message: string;
    label: string;
    apply: () => void;
  } | null>(null);
  const [showPruneHistoryConfirm, setShowPruneHistoryConfirm] = useState(false);
  const [pruneHistoryMsg, setPruneHistoryMsg] = useState<string | null>(null);
  const [viewportWidth, setViewportWidth] = useState(getReaderViewportWidth);
  const widthSliderMax = Math.max(480, viewportWidth);
  const isMobileSettings = viewportWidth < DESKTOP_READER_MIN_WIDTH_PX;
  const modeLabels = {
    paginated: 'reader.modePaginated',
    'chapter-scroll': 'reader.modeChapterScroll',
    'continuous-scroll': 'reader.modeContinuousScroll',
  } as const;
  const fontSummary = (font: FontStyleSettings, size: number) =>
    `${font.fontFamily.split(',')[0]?.replaceAll('"', '')} · ${size} px · ${font.lineHeight}`;
  const savedSizes = resolveReaderFontSizes(savedDeviceSettings, viewportWidth);
  const { group, menu, closeGroup } = useMobileSettingsMenu(
    isMobileSettings,
    {
      body: fontSummary(savedSettings.typography.body, savedSizes.body.size),
      heading: fontSummary(savedSettings.typography.heading, savedSizes.heading.size),
      status: fontSummary(savedSettings.typography.statusAndNotes, savedSizes.status.size),
      margins: `${savedDeviceSettings.marginHorizontalPx} × ${savedDeviceSettings.marginVerticalPx} px`,
      themeMode: t(`theme.${savedSettings.themeMode}`),
      reading: t(modeLabels[savedSettings.readingMode]),
      cache: formatBytes(storageBreakdown.bookCacheBytes),
      language: t(`language.${preference}`),
    },
    APP_VERSION
  );
  const draftGroup =
    isMobileSettings && group !== 'typographyReset' && group !== 'assets' && group !== 'service'
      ? group
      : null;
  const [draft, setDraft] = useState<{
    group: MobileSettingsGroup;
    baseline: ReaderSettings;
    current: ReaderSettings;
  } | null>(null);
  const [draftLanguage, setDraftLanguage] = useState<LanguagePreference | null>(null);
  const activeDraft = draftGroup && draft?.group === draftGroup ? draft : null;
  const settings = activeDraft?.current ?? savedSettings;
  const deviceSettings = activeDraft?.current ?? savedDeviceSettings;
  const hasSettingChanges = Boolean(
    activeDraft &&
    mergeSettingsDraft(activeDraft.baseline, activeDraft.current, activeDraft.baseline) !==
      activeDraft.baseline
  );
  const hasLanguageChanges =
    draftGroup === 'language' && draftLanguage !== null && draftLanguage !== preference;
  useLayoutEffect(() => {
    setDraft(null);
    setDraftLanguage(null);
  }, [draftGroup]);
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
  const applyDraft = () => {
    if (activeDraft && hasSettingChanges) {
      persistSettings((latest) =>
        mergeSettingsDraft(activeDraft.baseline, activeDraft.current, latest)
      );
    }
    if (hasLanguageChanges && draftLanguage) setPreference(draftLanguage);
    closeGroup();
  };
  const [charsDraft, setCharsDraft] = useState<string>(() => String(settings.charsPerPage));

  useEffect(() => {
    setCharsDraft(String(settings.charsPerPage));
  }, [settings.charsPerPage]);

  const commitCharsDraft = (raw: string) => {
    const trimmed = raw.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed)) {
      setCharsDraft(String(settings.charsPerPage));
      return;
    }
    const clamped = clampCharsPerPage(parsed);
    setCharsDraft(String(clamped));
    updateSettings((prev) => ({ ...prev, charsPerPage: clamped }));
  };

  const stepCharsPerPage = (delta: number) => {
    const next = clampCharsPerPage(settings.charsPerPage + delta);
    setCharsDraft(String(next));
    updateSettings((prev) => ({ ...prev, charsPerPage: next }));
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setViewportWidth(getReaderViewportWidth());
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const fontInputRef = useRef<HTMLInputElement>(null);
  const bgInputRef = useRef<HTMLInputElement>(null);
  const columnsContainerRef = useRef<HTMLDivElement>(null);
  const isDesktopWide = viewportWidth >= 1024;
  const fontSizes = resolveReaderFontSizes(deviceSettings, viewportWidth);
  const sizeLabelKey =
    viewportWidth < DESKTOP_READER_MIN_WIDTH_PX
      ? 'settings.mobileFontSizePx'
      : 'settings.desktopFontSizePx';
  const fontSizeControl = (group: keyof typeof fontSizes) => {
    const { key, min, max, size } = fontSizes[group];
    return {
      minSize: min,
      maxSize: max,
      sizeLabelKey,
      onSizeChange: (sizePx: number) =>
        updateDeviceSettings((prev) => ({ ...prev, [key]: sizePx })),
      size,
    } as const;
  };
  const { size: bodySize, ...bodySizeControl } = fontSizeControl('body');
  const { size: headingSize, ...headingSizeControl } = fontSizeControl('heading');
  const { size: statusSize, ...statusSizeControl } = fontSizeControl('status');
  const [balancedLayout, setBalancedLayout] = useState<
    (BalancedSettingsColumns & { hasMeasuredHeights: boolean }) | null
  >(null);

  const recomputeColumnBalance = useCallback(() => {
    if (!isDesktopWide) {
      setBalancedLayout((prev) => (prev === null ? prev : null));
      return;
    }
    const container = columnsContainerRef.current;
    if (!container) return;
    const heights: Partial<Record<SettingsCardId, number>> = {};
    let maxH = 0;
    const sections = container.querySelectorAll<HTMLElement>('section[data-settings-card]');
    sections.forEach((sec) => {
      const id = sec.dataset.settingsCard as SettingsCardId | undefined;
      if (!id) return;
      const h = sec.getBoundingClientRect().height || sec.offsetHeight || 0;
      heights[id] = h;
      if (h > maxH) maxH = h;
    });
    const hasMeasuredHeights = maxH > 0;
    const result = balanceSettingsColumns(
      SETTINGS_CARD_IDS,
      heights,
      'general',
      SETTINGS_COLUMN_GAP_PX
    );
    setBalancedLayout((prev) => {
      if (
        prev &&
        prev.hasMeasuredHeights === hasMeasuredHeights &&
        prev.left.join(',') === result.left.join(',') &&
        prev.right.join(',') === result.right.join(',') &&
        Math.round(prev.leftHeight) === Math.round(result.leftHeight) &&
        Math.round(prev.rightHeight) === Math.round(result.rightHeight)
      ) {
        return prev;
      }
      return { ...result, hasMeasuredHeights };
    });
  }, [isDesktopWide]);

  useLayoutEffect(() => {
    recomputeColumnBalance();
  }, [recomputeColumnBalance]);

  useEffect(() => {
    const container = columnsContainerRef.current;
    if (!container || !isDesktopWide || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      recomputeColumnBalance();
    });
    const sections = container.querySelectorAll<HTMLElement>('section[data-settings-card]');
    sections.forEach((sec) => ro.observe(sec));
    return () => ro.disconnect();
  }, [isDesktopWide, recomputeColumnBalance]);

  const getBalancedCardAttrs = (cardId: SettingsCardId) => {
    if (!isDesktopWide || !balancedLayout || !balancedLayout.hasMeasuredHeights) {
      const fallbackLeft = cardId === 'general' || cardId === 'typography';
      return {
        col: fallbackLeft ? 'left' : 'right',
        style: undefined,
      } as const;
    }
    const leftIdx = balancedLayout.left.indexOf(cardId);
    const rightIdx = balancedLayout.right.indexOf(cardId);
    const col = leftIdx !== -1 ? 'left' : 'right';
    const order = leftIdx !== -1 ? leftIdx : balancedLayout.left.length + rightIdx;
    const isLastLeft = leftIdx !== -1 && leftIdx === balancedLayout.left.length - 1;
    const spacerPx = isLastLeft
      ? Math.max(0, Math.ceil(balancedLayout.rightHeight - balancedLayout.leftHeight))
      : 0;
    return {
      col,
      style: {
        order,
        marginBottom: spacerPx > 0 ? `${spacerPx}px` : undefined,
      },
    } as const;
  };

  const wakeSupported = createWakeLockController().isSupported();

  const refreshCustomAssets = useCallback(async () => {
    const [all, breakdown] = await Promise.all([
      listCustomAssets(),
      new CacheManager().getStorageBreakdown(),
    ]);
    setCustomFonts(all.filter((a) => a.kind === 'font'));
    setCustomBgs(all.filter((a) => a.kind === 'background'));
    setStorageBreakdown(breakdown);
  }, []);

  useEffect(() => {
    void refreshCustomAssets();
    const unsubAssets = subscribeCustomAssetsChanged(() => {
      void refreshCustomAssets();
    });
    const unsubThumbs = subscribeCoverThumbnailsUpdated(() => {
      void refreshCustomAssets();
    });
    const unsubSync = subscribeSyncUpdated(() => {
      void refreshCustomAssets();
    });
    return () => {
      unsubAssets();
      unsubThumbs();
      unsubSync();
    };
  }, [refreshCustomAssets]);

  const showGroup = (...groups: MobileSettingsGroup[]) =>
    !isMobileSettings || (group !== null && groups.includes(group));
  const editingProfile =
    isMobileSettings && (group === 'light' || group === 'dark') ? group : desktopEditingProfile;

  const activeEditedProfile: ThemeProfile =
    editingProfile === 'dark' ? settings.darkProfile : settings.lightProfile;

  const updateProfile = (updater: (prev: ThemeProfile) => ThemeProfile) => {
    updateSettings((prev) => {
      if (editingProfile === 'dark') {
        return { ...prev, darkProfile: updater(prev.darkProfile) };
      }
      return { ...prev, lightProfile: updater(prev.lightProfile) };
    });
  };

  const applyPreset = (targetProfile: 'light' | 'dark', presetId: ThemePresetId) => {
    const preset = THEME_PRESETS[presetId];
    updateSettings((prev) => {
      if (targetProfile === 'dark') {
        return {
          ...prev,
          darkProfile: { ...preset, backgroundAssetId: prev.darkProfile.backgroundAssetId },
        };
      }
      return {
        ...prev,
        lightProfile: { ...preset, backgroundAssetId: prev.lightProfile.backgroundAssetId },
      };
    });
    setEditingProfile(targetProfile);
  };

  const handleImportFont = async (files: FileList | null) => {
    if (!files?.length) return;
    setAssetError(null);
    setAssetSyncNotice(null);
    try {
      const oversizedNames: string[] = [];
      let uploadedCount = 0;
      for (const file of Array.from(files)) {
        const rec = await importCustomFontFile(file);
        if ((rec.size ?? file.size) > CUSTOM_ASSET_SYNC_MAX_BYTES) {
          oversizedNames.push(file.name);
        } else {
          uploadedCount += 1;
        }
      }
      if (oversizedNames.length > 0) {
        setAssetSyncNotice(
          t('settings.assetTooLargeNotSynced', { name: oversizedNames.join(', ') })
        );
      }
      if (uploadedCount > 0) {
        await getCloudSyncEngine()?.markAssetsDirty();
      }
      await refreshCustomAssets();
    } catch (err) {
      setAssetError(
        t('settings.assetError', { message: err instanceof Error ? err.message : String(err) })
      );
    }
  };

  const handleImportBg = async (files: FileList | null) => {
    if (!files?.length) return;
    setAssetError(null);
    setAssetSyncNotice(null);
    try {
      const oversizedNames: string[] = [];
      let uploadedCount = 0;
      for (const file of Array.from(files)) {
        const rec = await importCustomBackgroundFile(file);
        if ((rec.size ?? file.size) > CUSTOM_ASSET_SYNC_MAX_BYTES) {
          oversizedNames.push(file.name);
        } else {
          uploadedCount += 1;
        }
      }
      if (oversizedNames.length > 0) {
        setAssetSyncNotice(
          t('settings.assetTooLargeNotSynced', { name: oversizedNames.join(', ') })
        );
      }
      if (uploadedCount > 0) {
        await getCloudSyncEngine()?.markAssetsDirty();
      }
      await refreshCustomAssets();
    } catch (err) {
      setAssetError(
        t('settings.assetError', { message: err instanceof Error ? err.message : String(err) })
      );
    }
  };

  const handleDeleteAsset = async (asset: CustomAssetRecord) => {
    if (asset.kind === 'font') {
      unregisterFontAssetFromBrowser(asset.id);
    }
    await deleteCustomAsset(asset.id);
    notifyCustomAssetsChanged();
    if (asset.kind === 'background') {
      updateSettings((prev) => ({
        ...prev,
        lightProfile:
          prev.lightProfile.backgroundAssetId === asset.id
            ? { ...prev.lightProfile, backgroundAssetId: undefined }
            : prev.lightProfile,
        darkProfile:
          prev.darkProfile.backgroundAssetId === asset.id
            ? { ...prev.darkProfile, backgroundAssetId: undefined }
            : prev.darkProfile,
      }));
    }
    if ((asset.size ?? asset.blob?.size ?? 0) <= CUSTOM_ASSET_SYNC_MAX_BYTES) {
      await getCloudSyncEngine()?.markAssetsDirty();
    }
    await refreshCustomAssets();
  };

  const requestDeleteAsset = (asset: CustomAssetRecord) => {
    setPendingDestructiveChange({
      title: t('common.delete'),
      message: t('settings.deleteAssetConfirm', { name: asset.name }),
      label: t('common.delete'),
      apply: () =>
        void handleDeleteAsset(asset).catch((err: unknown) => {
          setAssetError(
            t('settings.assetError', { message: err instanceof Error ? err.message : String(err) })
          );
        }),
    });
  };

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

  const generalCard = getBalancedCardAttrs('general');
  const typographyCard = getBalancedCardAttrs('typography');
  const themeProfilesCard = getBalancedCardAttrs('themeProfiles');
  const deviceCard = getBalancedCardAttrs('device');
  const customAssetsCard = getBalancedCardAttrs('customAssets');
  const readerCard = getBalancedCardAttrs('reader');
  const isBalancedDesktopActive = Boolean(isDesktopWide && balancedLayout?.hasMeasuredHeights);

  return (
    <div
      ref={columnsContainerRef}
      class={`settings-columns${isBalancedDesktopActive ? ' settings-columns-balanced' : ''}${isMobileSettings ? ' settings-columns-mobile' : ''}`}
      style={
        isBalancedDesktopActive && balancedLayout
          ? {
              height: `${Math.ceil(Math.max(balancedLayout.leftHeight, balancedLayout.rightHeight)) + 4}px`,
            }
          : undefined
      }
      data-testid="settings-view"
    >
      {menu}
      {draftGroup && (
        <MobileSettingsPreview
          key={draftGroup}
          group={draftGroup}
          settings={settings}
          theme={
            draftGroup === 'dark' ||
            (draftGroup !== 'light' &&
              (settings.themeMode === 'dark' ||
                (settings.themeMode === 'auto' &&
                  window.matchMedia?.('(prefers-color-scheme: dark)').matches)))
              ? settings.darkProfile
              : settings.lightProfile
          }
          viewportWidth={viewportWidth}
        />
      )}
      {/* Language & Theme Selector */}
      <section
        class="card"
        data-testid="general-section"
        data-settings-card="general"
        data-settings-col={generalCard.col}
        style={generalCard.style}
      >
        {!isMobileSettings && (
          <>
            <div class="library-header-row" style={{ marginBottom: '12px' }}>
              <h1 style={{ margin: 0 }}>{t('nav.settings')}</h1>
              <span
                class="badge"
                data-testid="settings-app-version"
                style={{ fontSize: '0.8rem', opacity: 0.85 }}
              >
                {`${t('app.name')} v${APP_VERSION}`}
              </span>
            </div>
          </>
        )}

        <div class="settings-section-grid">
          {showGroup('language') && (
            <>
              <label class="settings-field">
                <span>{t('language.label')}</span>
                <select
                  class="select-control"
                  data-testid="settings-lang-select"
                  value={draftGroup === 'language' ? (draftLanguage ?? preference) : preference}
                  onChange={(event) => {
                    const value = event.currentTarget.value as LanguagePreference;
                    if (draftGroup === 'language') setDraftLanguage(value);
                    else setPreference(value);
                  }}
                >
                  <option value="auto">{t('language.auto')}</option>
                  <option value="en">{t('language.en')}</option>
                  <option value="ru">{t('language.ru')}</option>
                </select>
              </label>
            </>
          )}

          {showGroup('themeMode') && (
            <>
              <div class="settings-field">
                <span>{t('theme.label')}</span>
                <div class="settings-preset-bar">
                  {(['light', 'dark', 'auto'] as ThemeMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      class={`nav-btn ${settings.themeMode === mode ? 'nav-btn-active' : ''}`}
                      data-testid={`settings-theme-${mode}`}
                      onClick={() => updateSettings((prev) => ({ ...prev, themeMode: mode }))}
                    >
                      {t(`theme.${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {showGroup('pageCount') && (
            <>
              <div class="settings-field">
                <label for="settings-chars-per-page">
                  {t('settings.charsPerPage', { value: settings.charsPerPage })}
                </label>
                <div class="spinbox-row" data-testid="settings-chars-per-page-spinbox">
                  <button
                    type="button"
                    class="nav-btn spinbox-btn"
                    data-testid="settings-chars-per-page-dec"
                    aria-label="-"
                    disabled={settings.charsPerPage <= MIN_CHARS_PER_PAGE}
                    onClick={() => stepCharsPerPage(-CHARS_PER_PAGE_STEP)}
                  >
                    −
                  </button>
                  <input
                    id="settings-chars-per-page"
                    type="number"
                    inputMode="numeric"
                    class="text-input spinbox-input"
                    min={MIN_CHARS_PER_PAGE}
                    max={MAX_CHARS_PER_PAGE}
                    step={CHARS_PER_PAGE_STEP}
                    data-testid="settings-chars-per-page"
                    value={charsDraft}
                    onInput={(e) => {
                      const val = (e.currentTarget as HTMLInputElement).value;
                      setCharsDraft(val);
                      const trimmed = val.trim();
                      if (!trimmed) return;
                      const n = Number(trimmed);
                      if (
                        Number.isInteger(n) &&
                        n >= MIN_CHARS_PER_PAGE &&
                        n <= MAX_CHARS_PER_PAGE
                      ) {
                        updateSettings((prev) => ({ ...prev, charsPerPage: n }));
                      }
                    }}
                    onChange={(e) => commitCharsDraft((e.currentTarget as HTMLInputElement).value)}
                    onBlur={(e) => commitCharsDraft((e.currentTarget as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        commitCharsDraft((e.currentTarget as HTMLInputElement).value);
                      }
                    }}
                  />
                  <button
                    type="button"
                    class="nav-btn spinbox-btn"
                    data-testid="settings-chars-per-page-inc"
                    aria-label="+"
                    disabled={settings.charsPerPage >= MAX_CHARS_PER_PAGE}
                    onClick={() => stepCharsPerPage(CHARS_PER_PAGE_STEP)}
                  >
                    +
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {showGroup('advanced') && (
          <>
            <label class="checkbox-row" style={{ marginTop: '10px' }}>
              <input
                type="checkbox"
                data-testid="settings-show-cloud-app-keys"
                checked={settings.showCloudAppKeys}
                onChange={(e) =>
                  updateSettings((p) => ({
                    ...p,
                    showCloudAppKeys: (e.target as HTMLInputElement).checked,
                  }))
                }
              />
              <span>{t('settings.showCloudAppKeys')}</span>
            </label>
          </>
        )}
      </section>

      {/* Typography & Layout Controls */}
      <section
        class="card"
        data-testid="typography-section"
        data-settings-card="typography"
        data-settings-col={typographyCard.col}
        style={typographyCard.style}
      >
        {showGroup('typographyReset') && (
          <>
            <div class="library-header-row">
              <h2 style={{ margin: 0 }}>{t('settings.typographySection')}</h2>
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
          </>
        )}

        {showGroup('body') && (
          <>
            <FontGroupEditor
              title={t('settings.fontGroupBody')}
              testIdPrefix="body"
              mobile={isMobileSettings}
              value={{ ...settings.typography.body, sizePx: bodySize }}
              {...bodySizeControl}
              customFonts={customFonts}
              onChange={(body) =>
                updateSettings((prev) => ({
                  ...prev,
                  typography: {
                    ...prev.typography,
                    body: { ...body, sizePx: prev.desktopBodySizePx },
                  },
                }))
              }
            />
          </>
        )}

        {showGroup('heading') && (
          <>
            <FontGroupEditor
              title={t('settings.fontGroupHeading')}
              testIdPrefix="heading"
              mobile={isMobileSettings}
              value={{ ...settings.typography.heading, sizePx: headingSize }}
              {...headingSizeControl}
              customFonts={customFonts}
              onChange={(heading) =>
                updateSettings((prev) => ({
                  ...prev,
                  typography: {
                    ...prev.typography,
                    heading: { ...heading, sizePx: prev.desktopHeadingSizePx },
                  },
                }))
              }
            />
          </>
        )}

        {showGroup('status') && (
          <>
            <FontGroupEditor
              title={t('settings.fontGroupStatus')}
              testIdPrefix="status"
              mobile={isMobileSettings}
              value={{ ...settings.typography.statusAndNotes, sizePx: statusSize }}
              {...statusSizeControl}
              customFonts={customFonts}
              onChange={(statusAndNotes) =>
                updateSettings((prev) => ({
                  ...prev,
                  typography: {
                    ...prev.typography,
                    statusAndNotes: { ...statusAndNotes, sizePx: prev.desktopStatusSizePx },
                  },
                }))
              }
            />
          </>
        )}

        <div class="settings-section-grid" style={{ marginTop: '14px' }}>
          {showGroup('paragraphs') && (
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
          )}

          {showGroup('alignment') && (
            <>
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
            </>
          )}
        </div>

        {showGroup('alignment') && (
          <>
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
          </>
        )}
      </section>
      {/* Independent Light & Dark Theme Profiles */}
      <section
        class="card"
        data-testid="theme-profiles-section"
        data-settings-card="themeProfiles"
        data-settings-col={themeProfilesCard.col}
        style={themeProfilesCard.style}
      >
        {!isMobileSettings && (
          <>
            <div class="library-header-row">
              <h2 style={{ margin: 0 }}>{t('settings.themeSection')}</h2>
              <div class="settings-preset-bar" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={editingProfile === 'light'}
                  class={`nav-btn ${editingProfile === 'light' ? 'nav-btn-active' : ''}`}
                  data-testid="profile-tab-light"
                  onClick={() => setEditingProfile('light')}
                >
                  {t('settings.profileLight')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editingProfile === 'dark'}
                  class={`nav-btn ${editingProfile === 'dark' ? 'nav-btn-active' : ''}`}
                  data-testid="profile-tab-dark"
                  onClick={() => setEditingProfile('dark')}
                >
                  {t('settings.profileDark')}
                </button>
              </div>
            </div>
          </>
        )}

        {showGroup('light', 'dark') && (
          <>
            <div style={{ marginTop: '12px' }}>
              <span
                class="muted"
                style={{ fontSize: '0.85rem', display: 'block', marginBottom: '6px' }}
              >
                {t('settings.presetsLabel')}
              </span>
              <div class="settings-preset-bar">
                {editingProfile === 'light' ? (
                  <>
                    <button
                      type="button"
                      class={`nav-btn ${activeEditedProfile.presetId === 'day' ? 'nav-btn-active' : ''}`}
                      data-testid="preset-day-btn"
                      onClick={() => applyPreset('light', 'day')}
                    >
                      {t('settings.presetDay')}
                    </button>
                    <button
                      type="button"
                      class={`nav-btn ${activeEditedProfile.presetId === 'sepia' ? 'nav-btn-active' : ''}`}
                      data-testid="preset-sepia-btn"
                      onClick={() => applyPreset('light', 'sepia')}
                    >
                      {t('settings.presetSepia')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      class={`nav-btn ${activeEditedProfile.presetId === 'night' ? 'nav-btn-active' : ''}`}
                      data-testid="preset-night-btn"
                      onClick={() => applyPreset('dark', 'night')}
                    >
                      {t('settings.presetNight')}
                    </button>
                    <button
                      type="button"
                      class={`nav-btn ${activeEditedProfile.presetId === 'amoled' ? 'nav-btn-active' : ''}`}
                      data-testid="preset-amoled-btn"
                      onClick={() => applyPreset('dark', 'amoled')}
                    >
                      {t('settings.presetAmoled')}
                    </button>
                  </>
                )}
              </div>
            </div>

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
          </>
        )}
      </section>

      {/* Device-Local Settings (never overwritten by cloud sync) */}
      <section
        class="card"
        data-testid="device-settings-section"
        data-settings-card="device"
        data-settings-col={deviceCard.col}
        style={deviceCard.style}
      >
        {!isMobileSettings && (
          <>
            <h2 style={{ marginTop: 0, marginBottom: '4px' }}>{t('settings.deviceSection')}</h2>
            <p class="muted" style={{ marginTop: 0, marginBottom: '12px', fontSize: '0.88rem' }}>
              {t('settings.deviceSectionHint')}
            </p>
          </>
        )}

        <div class="settings-section-grid">
          {showGroup('desktopWidth') && (
            <>
              <div class="settings-field">
                <div class="settings-inline-controls" style={{ justifyContent: 'space-between' }}>
                  <span id={'settings-desktop-width-label'}>
                    {deviceSettings.desktopMaxWidthMode === 'auto'
                      ? `${t('settings.desktopWidthMode')}: ${t('settings.desktopWidthAuto')}`
                      : t('settings.maxWidthPx', {
                          value: clampColumnWidthPx(
                            deviceSettings.desktopMaxWidthPx,
                            widthSliderMax
                          ),
                        })}
                  </span>
                  <label class="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid="desktop-width-auto-checkbox"
                      checked={deviceSettings.desktopMaxWidthMode === 'auto'}
                      onChange={(e) => {
                        const isAuto = (e.target as HTMLInputElement).checked;
                        updateDeviceSettings((prev) => ({
                          ...prev,
                          desktopMaxWidthMode: isAuto ? 'auto' : 'custom',
                          desktopMaxWidthPx: isAuto
                            ? prev.desktopMaxWidthPx
                            : clampColumnWidthPx(prev.desktopMaxWidthPx, widthSliderMax),
                        }));
                      }}
                    />
                    <span>{t('settings.desktopWidthAutoLabel')}</span>
                  </label>
                </div>
                <SettingsRange
                  mobile={isMobileSettings}
                  labelId={'settings-desktop-width-label'}
                  min={400}
                  max={widthSliderMax}
                  step={10}
                  disabled={deviceSettings.desktopMaxWidthMode === 'auto'}
                  data-testid="typography-max-width"
                  value={clampColumnWidthPx(deviceSettings.desktopMaxWidthPx, widthSliderMax)}
                  onValue={(nextValue) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      desktopMaxWidthMode: 'custom',
                      desktopMaxWidthPx: clampColumnWidthPx(nextValue, widthSliderMax),
                    }))
                  }
                />
              </div>
            </>
          )}

          {showGroup('cache') && (
            <>
              <label class="settings-field">
                <span>{t('settings.cacheQuotaLimit')}</span>
                <select
                  class="select-control"
                  data-testid="device-cache-limit"
                  value={deviceSettings.cacheLimitPreset}
                  onChange={(e) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      cacheLimitPreset: (e.target as HTMLSelectElement).value as CacheLimitPreset,
                    }))
                  }
                >
                  <option value="auto">{t('settings.cacheQuotaAuto')}</option>
                  <option value="500mb">{t('settings.cacheQuota500mb')}</option>
                  <option value="1gb">{t('settings.cacheQuota1gb')}</option>
                  <option value="2gb">{t('settings.cacheQuota2gb')}</option>
                </select>
              </label>
            </>
          )}

          {showGroup('margins') && (
            <>
              <div class="settings-field">
                <span id={'settings-margin-horizontal-label'}>
                  {t('settings.marginHorizontal', { value: deviceSettings.marginHorizontalPx })}
                </span>
                <SettingsRange
                  mobile={isMobileSettings}
                  labelId={'settings-margin-horizontal-label'}
                  min={4}
                  max={64}
                  step={2}
                  value={deviceSettings.marginHorizontalPx}
                  onValue={(nextValue) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      marginHorizontalPx: nextValue,
                    }))
                  }
                />
              </div>

              <div class="settings-field">
                <span id={'settings-margin-vertical-label'}>
                  {t('settings.marginVertical', { value: deviceSettings.marginVerticalPx })}
                </span>
                <SettingsRange
                  mobile={isMobileSettings}
                  labelId={'settings-margin-vertical-label'}
                  min={0}
                  max={48}
                  step={2}
                  data-testid="typography-margin-vertical"
                  value={deviceSettings.marginVerticalPx}
                  onValue={(nextValue) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      marginVerticalPx: nextValue,
                    }))
                  }
                />
              </div>
            </>
          )}
        </div>

        {showGroup('controls') && (
          <>
            <div class="settings-toggles" style={{ marginTop: '12px' }}>
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  data-testid="typography-wakelock"
                  checked={deviceSettings.wakeLock}
                  onChange={(e) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      wakeLock: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.wakeLock')}</span>
              </label>
              {!wakeSupported && (
                <span class="muted" style={{ fontSize: '0.8rem' }}>
                  {t('settings.wakeLockUnsupported')}
                </span>
              )}

              <label class="checkbox-row">
                <input
                  type="checkbox"
                  checked={deviceSettings.enableTapZones}
                  onChange={(e) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      enableTapZones: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.enableTapZones')}</span>
              </label>

              <label class="checkbox-row">
                <input
                  type="checkbox"
                  checked={deviceSettings.enableSwipe}
                  onChange={(e) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      enableSwipe: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.enableSwipe')}</span>
              </label>

              <label class="checkbox-row">
                <input
                  type="checkbox"
                  data-testid="device-extended-reading-area"
                  checked={deviceSettings.extendedReadingArea}
                  onChange={(e) =>
                    updateDeviceSettings((prev) => ({
                      ...prev,
                      extendedReadingArea: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.extendedReadingArea')}</span>
              </label>

              {isTauri() && (
                <label class="checkbox-row">
                  <input
                    type="checkbox"
                    checked={deviceSettings.enablePinchZoom}
                    onChange={(e) =>
                      updateDeviceSettings((prev) => ({
                        ...prev,
                        enablePinchZoom: (e.target as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span>{t('settings.enablePinchZoom')}</span>
                </label>
              )}
            </div>
          </>
        )}

        {showGroup('service') && (
          <>
            <div class="service-data-box" data-testid="app-service-data-section">
              <strong>{t('settings.serviceDataTitle')}</strong>
              <p class="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                {t('settings.serviceDataHint')}
              </p>
              <ul class="service-data-list">
                <li data-testid="service-data-progress">
                  {t('settings.serviceDataProgress', {
                    count: storageBreakdown.readingStatesCount,
                    size: formatBytes(storageBreakdown.readingStatesBytes),
                  })}
                </li>
                <li data-testid="service-data-assets">
                  {t('settings.serviceDataAssets', {
                    count: storageBreakdown.customAssetsCount,
                    size: formatBytes(storageBreakdown.customAssetsBytes),
                  })}
                </li>
                <li data-testid="service-data-thumbnails">
                  {t('settings.serviceDataThumbnails', {
                    count: storageBreakdown.coverThumbnailsCount,
                    size: formatBytes(storageBreakdown.coverThumbnailsBytes),
                  })}
                </li>
                <li data-testid="service-data-shell">
                  {t('settings.serviceDataShell', {
                    size: formatBytes(storageBreakdown.appShellBytes),
                    total: formatBytes(storageBreakdown.totalBrowserUsageBytes),
                    quota: formatBytes(storageBreakdown.quotaBytes),
                  })}
                </li>
              </ul>
              <div class="settings-inline-controls">
                <button
                  type="button"
                  class="nav-btn"
                  data-testid="prune-old-history-btn"
                  onClick={() => setShowPruneHistoryConfirm(true)}
                >
                  {t('settings.pruneHistoryBtn')}
                </button>
                <button
                  type="button"
                  class="nav-btn"
                  data-testid="clear-service-data-btn"
                  onClick={() => setShowResetServiceConfirm(true)}
                >
                  {t('settings.clearServiceDataBtn')}
                </button>
              </div>
              {pruneHistoryMsg && (
                <div class="muted" data-testid="prune-history-status" style={{ marginTop: '8px' }}>
                  {pruneHistoryMsg}
                </div>
              )}
            </div>

            {showPruneHistoryConfirm && (
              <ConfirmDialog
                title={t('settings.pruneHistoryConfirmTitle')}
                message={t('settings.pruneHistoryConfirmBody')}
                confirmLabel={t('common.confirm')}
                cancelLabel={t('common.cancel')}
                confirmDanger
                onCancel={() => setShowPruneHistoryConfirm(false)}
                onConfirm={async () => {
                  setShowPruneHistoryConfirm(false);
                  const engine =
                    getCloudSyncEngine() ??
                    new CloudSyncEngine({
                      getSyncProvider: () => null,
                      fileStore: getPlatform().fileStore,
                    });
                  const res = await engine.pruneOldHistoryEntries();
                  setPruneHistoryMsg(
                    res.removedCount > 0
                      ? t('settings.pruneHistoryResult', { count: res.removedCount })
                      : t('settings.pruneHistoryNone')
                  );
                  await refreshCustomAssets();
                }}
              />
            )}

            {showResetServiceConfirm && (
              <ConfirmDialog
                title={t('settings.clearServiceDataConfirmTitle')}
                message={t('settings.clearServiceDataConfirmBody', {
                  size: formatBytes(
                    storageBreakdown.readingStatesBytes +
                      storageBreakdown.customAssetsBytes +
                      storageBreakdown.coverThumbnailsBytes
                  ),
                })}
                confirmLabel={t('common.confirm')}
                cancelLabel={t('common.cancel')}
                confirmDanger
                onCancel={() => setShowResetServiceConfirm(false)}
                onConfirm={async () => {
                  setShowResetServiceConfirm(false);
                  await new CacheManager().clearAppAndServiceData();
                  await refreshCustomAssets();
                }}
              />
            )}
          </>
        )}
      </section>

      {/* Custom Fonts & Background Textures */}
      {showGroup('assets') && (
        <section
          class="card"
          data-testid="custom-assets-section"
          data-settings-card="customAssets"
          data-settings-col={customAssetsCard.col}
          style={customAssetsCard.style}
        >
          <div class="library-header-row">
            <h2 style={{ margin: 0 }}>{t('settings.customAssetsSection')}</h2>
            <div class="settings-preset-bar">
              <input
                ref={fontInputRef}
                type="file"
                accept=".ttf,.otf,.woff2,.woff,.zip"
                style={{ display: 'none' }}
                onChange={(e) => {
                  void handleImportFont((e.target as HTMLInputElement).files);
                  (e.target as HTMLInputElement).value = '';
                }}
              />
              <button
                type="button"
                class="nav-btn"
                data-testid="import-font-btn"
                onClick={() => fontInputRef.current?.click()}
              >
                {t('settings.importFontBtn')}
              </button>

              <input
                ref={bgInputRef}
                type="file"
                accept=".jpg,.jpeg,.png,.webp"
                style={{ display: 'none' }}
                onChange={(e) => {
                  void handleImportBg((e.target as HTMLInputElement).files);
                  (e.target as HTMLInputElement).value = '';
                }}
              />
              <button
                type="button"
                class="nav-btn"
                data-testid="import-bg-btn"
                onClick={() => bgInputRef.current?.click()}
              >
                {t('settings.importBgBtn')}
              </button>
            </div>
          </div>

          {assetError && <div class="error-banner">{assetError}</div>}
          {assetSyncNotice && (
            <div class="status-banner" role="status" data-testid="asset-sync-notice">
              {assetSyncNotice}
            </div>
          )}
          {getCloudSyncEngine()?.getStatus().lastAssetWarning && (
            <div class="status-banner" role="status" data-testid="asset-sync-warning">
              {t('settings.assetSyncWarning', {
                message: getCloudSyncEngine()?.getStatus().lastAssetWarning ?? '',
              })}
            </div>
          )}

          <div class="settings-section-grid" style={{ marginTop: '12px' }}>
            <div>
              <strong>{t('settings.fontFamily')}</strong>
              {customFonts.length === 0 ? (
                <p class="muted" style={{ fontSize: '0.85rem' }}>
                  {t('settings.noCustomFonts')}
                </p>
              ) : (
                <ul class="custom-asset-list">
                  {customFonts.map((cf) => (
                    <li key={cf.id} class="custom-asset-row">
                      <span>
                        {cf.name}
                        {(cf.size ?? cf.blob?.size ?? 0) > CUSTOM_ASSET_SYNC_MAX_BYTES && (
                          <>
                            {' '}
                            <span class="badge" data-testid={`asset-local-only-${cf.id}`}>
                              {t('settings.assetLocalOnlyBadge')}
                            </span>
                          </>
                        )}
                      </span>
                      <button type="button" class="nav-btn" onClick={() => requestDeleteAsset(cf)}>
                        {t('common.delete')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <strong>{t('settings.backgroundImageLabel')}</strong>
              {customBgs.length === 0 ? (
                <p class="muted" style={{ fontSize: '0.85rem' }}>
                  {t('settings.noCustomBackgrounds')}
                </p>
              ) : (
                <ul class="custom-asset-list">
                  {customBgs.map((bg) => (
                    <li key={bg.id} class="custom-asset-row">
                      <span>
                        {bg.name}
                        {(bg.size ?? bg.blob?.size ?? 0) > CUSTOM_ASSET_SYNC_MAX_BYTES && (
                          <>
                            {' '}
                            <span class="badge" data-testid={`asset-local-only-${bg.id}`}>
                              {t('settings.assetLocalOnlyBadge')}
                            </span>
                          </>
                        )}
                      </span>
                      <div class="search-nav-btns">
                        <button
                          type="button"
                          class="nav-btn"
                          onClick={() =>
                            updateSettings((prev) => ({
                              ...prev,
                              lightProfile: { ...prev.lightProfile, backgroundAssetId: bg.id },
                            }))
                          }
                        >
                          {t('settings.applyLight')}
                        </button>
                        <button
                          type="button"
                          class="nav-btn"
                          onClick={() =>
                            updateSettings((prev) => ({
                              ...prev,
                              darkProfile: { ...prev.darkProfile, backgroundAssetId: bg.id },
                            }))
                          }
                        >
                          {t('settings.applyDark')}
                        </button>
                        <button
                          type="button"
                          class="nav-btn"
                          onClick={() => requestDeleteAsset(bg)}
                        >
                          {t('common.delete')}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Reader Interactions & 9-Zone Tap Grid */}
      <section
        class="card"
        data-testid="reader-tapzones-section"
        data-settings-card="reader"
        data-settings-col={readerCard.col}
        style={readerCard.style}
      >
        {!isMobileSettings && (
          <>
            <h2 style={{ marginTop: 0 }}>{t('settings.readerSection')}</h2>
          </>
        )}

        {isMobileSettings && group === 'reading' && (
          <label class="settings-field">
            <span>{t('reader.modeLabel')}</span>
            <select
              class="select-control"
              value={settings.readingMode}
              onChange={(event) => {
                const readingMode = event.currentTarget.value as ReadingMode;
                updateSettings((prev) => ({ ...prev, readingMode }));
              }}
            >
              {Object.entries(modeLabels).map(([id, label]) => (
                <option key={id} value={id}>
                  {t(label)}
                </option>
              ))}
            </select>
          </label>
        )}
        {showGroup('reading') && (
          <>
            <div class="settings-toggles">
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  checked={settings.showProgressBarInFullscreen}
                  onChange={(e) =>
                    updateSettings((p) => ({
                      ...p,
                      showProgressBarInFullscreen: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.showProgressFullscreen')}</span>
              </label>
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  data-testid="settings-show-header-fullscreen"
                  checked={settings.showHeaderInFullscreen}
                  onChange={(e) =>
                    updateSettings((p) => ({
                      ...p,
                      showHeaderInFullscreen: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t('settings.showHeaderFullscreen')}</span>
              </label>
            </div>
          </>
        )}

        {showGroup('tapZones') && (
          <>
            <div class="library-header-row" style={{ marginTop: '16px' }}>
              <h3 style={{ margin: 0 }}>{t('settings.tapZonesTitle')}</h3>
              <button
                type="button"
                class="nav-btn"
                data-testid="reset-tap-zones"
                onClick={() =>
                  setPendingDestructiveChange({
                    title: t('settings.resetTapZones'),
                    message: t('settings.resetTapZonesConfirm'),
                    label: t('common.confirm'),
                    apply: () =>
                      updateSettings((p) => ({ ...p, tapZones: { ...DEFAULT_TAP_ZONES } })),
                  })
                }
              >
                {t('settings.resetTapZones')}
              </button>
            </div>

            <div class="tap-grid-config" data-testid="tap-grid-config">
              {TAP_ZONE_KEYS.map((zoneKey) => (
                <label key={zoneKey} class="tap-zone-cell">
                  <span class="tap-zone-label">{t(`settings.tapZone.${zoneKey}`)}</span>
                  <select
                    class="select-control"
                    value={settings.tapZones[zoneKey]}
                    onChange={(e) => {
                      const val = (e.target as HTMLSelectElement).value as TapZoneAction;
                      updateSettings((p) => ({
                        ...p,
                        tapZones: { ...p.tapZones, [zoneKey]: val },
                      }));
                    }}
                  >
                    {TAP_ACTIONS.map((act) => (
                      <option key={act} value={act}>
                        {t(`settings.tapAction.${act}`)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </>
        )}
      </section>
      {draftGroup && (
        <div class="settings-draft-actions">
          <button
            type="button"
            class="nav-btn"
            data-testid="settings-draft-cancel"
            onClick={closeGroup}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            class="primary-btn"
            data-testid="settings-draft-apply"
            disabled={!hasSettingChanges && !hasLanguageChanges}
            onClick={applyDraft}
          >
            {t('settings.mobileApply')}
          </button>
        </div>
      )}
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
