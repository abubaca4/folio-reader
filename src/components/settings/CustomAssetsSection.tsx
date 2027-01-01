import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { t, type TranslationKey } from '@/i18n';
import {
  CacheManager,
  CUSTOM_ASSET_SYNC_MAX_BYTES,
  deleteCustomAsset,
  importCustomBackgroundFile,
  importCustomFontFile,
  listCustomAssets,
  notifyCustomAssetsChanged,
  type StorageBreakdown,
  subscribeCoverThumbnailsUpdated,
  subscribeCustomAssetsChanged,
  unregisterFontAssetFromBrowser,
} from '@/storage';
import { getCloudSyncEngine, subscribeSyncUpdated } from '@/sync';
import type { CustomAssetRecord } from '@/types/reader';
import { removeThemeBackground, updateCustomThemeProfile } from './themeProfileDraft';
import type { SettingsConfirmation, SettingsUpdater } from './useSettingsDraft';

type EditableProfiles = { light: boolean; dark: boolean };

export function useCustomAssetList() {
  const [customFonts, setCustomFonts] = useState<CustomAssetRecord[]>([]);
  const [customBgs, setCustomBgs] = useState<CustomAssetRecord[]>([]);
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
  const refreshCustomAssets = useCallback(async () => {
    const [all, breakdown] = await Promise.all([
      listCustomAssets(),
      new CacheManager().getStorageBreakdown(),
    ]);
    setCustomFonts(all.filter((a) => a.kind === 'font'));
    setCustomBgs(all.filter((a) => a.kind === 'background'));
    setStorageBreakdown(breakdown);
  }, []);
  return { customFonts, customBgs, storageBreakdown, refreshCustomAssets };
}

export function useCustomAssetUpdates(refreshCustomAssets: () => Promise<void>) {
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
}

function useCustomAssetActions(
  refreshCustomAssets: () => Promise<void>,
  updateSettings: SettingsUpdater,
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void
) {
  const [assetError, setAssetError] = useState<string | null>(null);
  const [assetSyncNotice, setAssetSyncNotice] = useState<string | null>(null);
  const handleImportAssets = async (
    files: FileList | null,
    importAsset: (file: File) => Promise<CustomAssetRecord>
  ) => {
    if (!files?.length) return;
    setAssetError(null);
    setAssetSyncNotice(null);
    try {
      const oversizedNames: string[] = [];
      let uploadedCount = 0;
      for (const file of Array.from(files)) {
        const rec = await importAsset(file);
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
      updateSettings((prev) => removeThemeBackground(prev, asset.id));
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
  return { handleImportAssets, requestDeleteAsset, assetError, assetSyncNotice };
}

export function CustomAssetsSection({
  active,
  lightEditable,
  darkEditable,
  assets: { customFonts, customBgs, refreshCustomAssets },
  updateSettings,
  setPendingDestructiveChange,
}: {
  active: boolean;
  lightEditable: boolean;
  darkEditable: boolean;
  assets: ReturnType<typeof useCustomAssetList>;
  updateSettings: SettingsUpdater;
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void;
}) {
  const { handleImportAssets, requestDeleteAsset, assetError, assetSyncNotice } =
    useCustomAssetActions(refreshCustomAssets, updateSettings, setPendingDestructiveChange);
  if (!active) return null;
  const warning = getCloudSyncEngine()?.getStatus().lastAssetWarning;
  const editableProfiles = { light: lightEditable, dark: darkEditable };
  return (
    <section class="card" data-testid="custom-assets-section">
      <div class="library-header-row">
        <div class="settings-preset-bar">
          <AssetImportButton
            accept=".ttf,.otf,.woff2,.woff,.zip"
            testId="import-font-btn"
            label={t('settings.importFontBtn')}
            onImport={(files) => void handleImportAssets(files, importCustomFontFile)}
          />
          <AssetImportButton
            accept=".jpg,.jpeg,.png,.webp"
            testId="import-bg-btn"
            label={t('settings.importBgBtn')}
            onImport={(files) => void handleImportAssets(files, importCustomBackgroundFile)}
          />
        </div>
      </div>
      {assetError && <div class="error-banner">{assetError}</div>}
      {assetSyncNotice && (
        <div class="status-banner" role="status" data-testid="asset-sync-notice">
          {assetSyncNotice}
        </div>
      )}
      {warning && (
        <div class="status-banner" role="status" data-testid="asset-sync-warning">
          {t('settings.assetSyncWarning', { message: warning })}
        </div>
      )}
      <div class="settings-section-grid" style={{ marginTop: '12px' }}>
        <AssetList
          title="settings.fontFamily"
          empty="settings.noCustomFonts"
          assets={customFonts}
          {...{ requestDeleteAsset, updateSettings }}
        />
        <AssetList
          title="settings.backgroundImageLabel"
          empty="settings.noCustomBackgrounds"
          assets={customBgs}
          {...{ requestDeleteAsset, updateSettings }}
          editableProfiles={editableProfiles}
        />
      </div>
    </section>
  );
}

function AssetImportButton({
  accept,
  testId,
  label,
  onImport,
}: {
  accept: string;
  testId: string;
  label: string;
  onImport: (files: FileList | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        style={{ display: 'none' }}
        onChange={(e) => {
          onImport(e.currentTarget.files);
          e.currentTarget.value = '';
        }}
      />
      <button
        type="button"
        class="nav-btn"
        data-testid={testId}
        onClick={() => inputRef.current?.click()}
      >
        {label}
      </button>
    </>
  );
}

function AssetList({
  title,
  empty,
  assets,
  requestDeleteAsset,
  updateSettings,
  editableProfiles,
}: {
  title: TranslationKey;
  empty: TranslationKey;
  assets: CustomAssetRecord[];
  requestDeleteAsset: (asset: CustomAssetRecord) => void;
  updateSettings: SettingsUpdater;
  editableProfiles?: EditableProfiles;
}) {
  return (
    <div>
      <strong>{t(title)}</strong>
      {assets.length > 0 &&
        editableProfiles &&
        (!editableProfiles.light || !editableProfiles.dark) && (
          <p class="muted">{t('settings.textureCopyPreset')}</p>
        )}
      {assets.length === 0 ? (
        <p class="muted" style={{ fontSize: '0.85rem' }}>
          {t(empty)}
        </p>
      ) : (
        <ul class="custom-asset-list">
          {assets.map((asset) => (
            <AssetRow
              key={asset.id}
              {...{ asset, requestDeleteAsset, updateSettings, editableProfiles }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AssetRow({
  asset,
  requestDeleteAsset,
  updateSettings,
  editableProfiles,
}: {
  asset: CustomAssetRecord;
  requestDeleteAsset: (asset: CustomAssetRecord) => void;
  updateSettings: SettingsUpdater;
  editableProfiles?: EditableProfiles;
}) {
  const applyBackground = (mode: 'light' | 'dark') =>
    updateSettings((prev) => updateCustomThemeProfile(prev, mode, { backgroundAssetId: asset.id }));
  const deleteButton = (
    <button type="button" class="nav-btn" onClick={() => requestDeleteAsset(asset)}>
      {t('common.delete')}
    </button>
  );
  return (
    <li class="custom-asset-row">
      <span>
        {asset.name}
        {(asset.size ?? asset.blob?.size ?? 0) > CUSTOM_ASSET_SYNC_MAX_BYTES && (
          <>
            {' '}
            <span class="badge" data-testid={`asset-local-only-${asset.id}`}>
              {t('settings.assetLocalOnlyBadge')}
            </span>
          </>
        )}
      </span>
      {editableProfiles ? (
        <div class="search-nav-btns">
          {(['light', 'dark'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              class="nav-btn"
              data-testid={`apply-background-${mode}-${asset.id}`}
              disabled={!editableProfiles[mode]}
              onClick={() => applyBackground(mode)}
            >
              {t(mode === 'light' ? 'settings.applyLight' : 'settings.applyDark')}
            </button>
          ))}
          {deleteButton}
        </div>
      ) : (
        deleteButton
      )}
    </li>
  );
}
