import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useI18n } from '@/i18n';
import { formatBytes } from '@/utils/formatBytes';
import { type CatalogScanOptions, useCatalogScan } from './catalog/useCatalogScan';

export interface MetadataCatalogScanControlProps extends CatalogScanOptions {
  compact?: boolean;
}

export function MetadataCatalogScanControl({
  compact = false,
  ...options
}: MetadataCatalogScanControlProps) {
  const { t } = useI18n();
  const { sourceId } = options;
  const {
    phase,
    pendingPlan,
    progress,
    handlePrepareScan,
    handleConfirmScan,
    handleCancelScan,
    cancelConfirmation,
  } = useCatalogScan(options);

  return (
    <>
      <div class={`metadata-catalog-control ${compact ? 'metadata-catalog-compact' : ''}`}>
        {phase === 'scanning' ? (
          <div class="metadata-catalog-progress-row" data-testid={`catalog-progress-${sourceId}`}>
            <span class="muted">
              {t('library.metadataCatalogScanning', {
                done: String(progress?.done ?? 0),
                total: String(progress?.total ?? 0),
                file: progress?.currentFileName ?? '',
              })}
            </span>
            <button
              type="button"
              class="nav-btn"
              data-testid={`cancel-catalog-btn-${sourceId}`}
              onClick={handleCancelScan}
            >
              {t('common.cancel')}
            </button>
          </div>
        ) : (
          <button
            type="button"
            class="nav-btn"
            data-testid={`scan-catalog-btn-${sourceId}`}
            disabled={phase === 'preparing'}
            onClick={() => void handlePrepareScan()}
          >
            {phase === 'preparing'
              ? t('library.metadataCatalogPreparing')
              : t('library.metadataCatalogScanBtn')}
          </button>
        )}
      </div>

      {phase === 'confirm' && pendingPlan && (
        <ConfirmDialog
          title={t('library.metadataCatalogConfirmTitle')}
          message={t('library.metadataCatalogConfirmBody', {
            count: String(pendingPlan.toScanFiles.length),
            size: formatBytes(pendingPlan.totalScanBytes),
            skipped: String(pendingPlan.unchangedEntries.length),
          })}
          confirmLabel={t('library.metadataCatalogConfirmStart')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => void handleConfirmScan()}
          onCancel={cancelConfirmation}
        />
      )}
    </>
  );
}
