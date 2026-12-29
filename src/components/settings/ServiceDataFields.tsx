import { t } from '@/i18n';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { getPlatform } from '@/platform';
import { CacheManager, type StorageBreakdown } from '@/storage';
import { CloudSyncEngine, getCloudSyncEngine } from '@/sync';
import { formatBytes } from '@/utils/formatBytes';

export function ServiceDataFields({
  storageBreakdown,
  refreshCustomAssets,
  showResetServiceConfirm,
  setShowResetServiceConfirm,
  showPruneHistoryConfirm,
  setShowPruneHistoryConfirm,
  pruneHistoryMsg,
  setPruneHistoryMsg,
}: {
  storageBreakdown: StorageBreakdown;
  refreshCustomAssets: () => Promise<void>;
  showResetServiceConfirm: boolean;
  setShowResetServiceConfirm: (value: boolean) => void;
  showPruneHistoryConfirm: boolean;
  setShowPruneHistoryConfirm: (value: boolean) => void;
  pruneHistoryMsg: string | null;
  setPruneHistoryMsg: (value: string | null) => void;
}) {
  return (
    <>
      <ServiceDataSummary
        {...{
          storageBreakdown,
          pruneHistoryMsg,
          setShowPruneHistoryConfirm,
          setShowResetServiceConfirm,
        }}
      />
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
  );
}

function ServiceDataSummary({
  storageBreakdown,
  pruneHistoryMsg,
  setShowPruneHistoryConfirm,
  setShowResetServiceConfirm,
}: {
  storageBreakdown: StorageBreakdown;
  pruneHistoryMsg: string | null;
  setShowPruneHistoryConfirm: (value: boolean) => void;
  setShowResetServiceConfirm: (value: boolean) => void;
}) {
  return (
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
  );
}
