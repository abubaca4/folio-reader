import { useEffect, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useI18n } from '@/i18n';
import {
  type BookSourceProvider,
  getConnectionStore,
  type SyncProvider,
} from '@/storage';
import {
  getLocalMetadataCatalog,
  listCloudTreeBookFiles,
  type MetadataCatalogDiffPlan,
  type MetadataCatalogScanProgress,
  notifyMetadataCatalogUpdated,
  planMetadataCatalogScan,
  readRemoteMetadataCatalog,
  runIncrementalMetadataCatalogScan,
  saveLocalMetadataCatalog,
  writeRemoteMetadataCatalog,
} from '@/sync';
import { formatBytes } from '@/utils/formatBytes';

export interface MetadataCatalogScanControlProps {
  sourceId: string;
  sourceProvider?: BookSourceProvider | null;
  syncProvider?: SyncProvider | null;
  compact?: boolean;
  onStatusMessage?: (message: string) => void;
  onCatalogCompleted?: () => void;
}

type ScanPhase = 'idle' | 'preparing' | 'confirm' | 'scanning';

export function MetadataCatalogScanControl({
  sourceId,
  sourceProvider: explicitSourceProvider,
  syncProvider: explicitSyncProvider,
  compact = false,
  onStatusMessage,
  onCatalogCompleted,
}: MetadataCatalogScanControlProps) {
  const { t } = useI18n();
  const connStore = getConnectionStore();
  const [phase, setPhase] = useState<ScanPhase>('idle');
  const [pendingPlan, setPendingPlan] = useState<MetadataCatalogDiffPlan | null>(null);
  const [progress, setProgress] = useState<MetadataCatalogScanProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, [sourceId]);

  const resolveProviders = () => {
    const src = explicitSourceProvider ?? connStore.getBookSourceProvider(sourceId) ?? null;
    const sync = explicitSyncProvider ?? connStore.getSyncProvider(sourceId);
    return { src, sync };
  };

  const handlePrepareScan = async () => {
    if (phase !== 'idle') return;
    const { src, sync } = resolveProviders();
    if (!src) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('preparing');

    try {
      let existing = await getLocalMetadataCatalog(sourceId);
      if (!existing && sync) {
        try {
          existing = await readRemoteMetadataCatalog(sync, src);
          if (existing) {
            await saveLocalMetadataCatalog(sourceId, existing);
            notifyMetadataCatalogUpdated(sourceId);
          }
        } catch {
          // Ignore missing or unreadable remote catalog and scan cleanly
        }
      }

      const remoteBooks = await listCloudTreeBookFiles(src, controller.signal);
      if (controller.signal.aborted) {
        setPhase('idle');
        return;
      }

      const plan = planMetadataCatalogScan(remoteBooks, existing?.entries ?? []);
      if (plan.toScanFiles.length === 0) {
        // Persist pruned/verified state if deletions occurred or catalog hasn't been written yet
        if (plan.prunedCount > 0 || !existing) {
          const updated = {
            schemaVersion: 1 as const,
            updatedAt: Date.now(),
            entries: plan.unchangedEntries,
          };
          await saveLocalMetadataCatalog(sourceId, updated);
          if (sync) {
            try {
              await writeRemoteMetadataCatalog(sync, updated, src);
            } catch {
              // Read-only shares still keep local IndexedDB index
            }
          }
          notifyMetadataCatalogUpdated(sourceId);
          void connStore.persistCloudConfigForConnection(sourceId, {
            lastIndexedAt: updated.updatedAt,
            indexedCount: updated.entries.length,
          });
        }
        onStatusMessage?.(
          t('library.metadataCatalogUpToDate', {
            total: String(plan.unchangedEntries.length),
          })
        );
        onCatalogCompleted?.();
        setPhase('idle');
        return;
      }

      setPendingPlan(plan);
      setPhase('confirm');
    } catch (err) {
      setPhase('idle');
      if (err instanceof DOMException && err.name === 'AbortError') return;
      onStatusMessage?.(
        t('library.metadataCatalogError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  };

  const handleConfirmScan = async () => {
    const plan = pendingPlan;
    if (!plan) {
      setPhase('idle');
      return;
    }
    const { src, sync } = resolveProviders();
    if (!src) {
      setPhase('idle');
      setPendingPlan(null);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('scanning');
    setProgress({ done: 0, total: plan.toScanFiles.length, currentFileName: '' });

    try {
      const result = await runIncrementalMetadataCatalogScan({
        sourceProvider: src,
        syncProvider: sync,
        plan,
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      });

      void connStore.persistCloudConfigForConnection(sourceId, {
        lastIndexedAt: result.catalog.updatedAt,
        indexedCount: result.catalog.entries.length,
      });

      if (result.cancelled) {
        onStatusMessage?.(
          t('library.metadataCatalogCancelled', {
            scanned: String(result.scannedCount),
            total: String(result.catalog.entries.length),
          })
        );
      } else {
        onStatusMessage?.(
          t('library.metadataCatalogDone', {
            scanned: String(result.scannedCount),
            skipped: String(result.unchangedCount),
            total: String(result.catalog.entries.length),
          })
        );
      }
      onCatalogCompleted?.();
    } catch (err) {
      onStatusMessage?.(
        t('library.metadataCatalogError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      abortRef.current = null;
      setPendingPlan(null);
      setProgress(null);
      setPhase('idle');
    }
  };

  const handleCancelConfirm = () => {
    setPendingPlan(null);
    setPhase('idle');
  };

  const handleAbortActiveScan = () => {
    abortRef.current?.abort();
  };

  return (
    <span class="metadata-catalog-control">
      {phase === 'scanning' ? (
        <span
          class="catalog-scan-progress-row"
          data-testid={`catalog-scan-progress-${sourceId}`}
        >
          <span class="muted">
            {t('library.metadataCatalogScanning', {
              done: String(progress?.done ?? 0),
              total: String(progress?.total ?? pendingPlan?.toScanFiles.length ?? 0),
              file: progress?.currentFileName || '…',
            })}
          </span>
          <button
            type="button"
            class="nav-btn"
            data-testid={`catalog-scan-cancel-${sourceId}`}
            onClick={handleAbortActiveScan}
          >
            {t('common.cancel')}
          </button>
        </span>
      ) : (
        <button
          type="button"
          class={compact ? 'nav-btn' : 'nav-btn secondary-action-btn'}
          disabled={phase === 'preparing'}
          data-testid={`scan-catalog-btn-${sourceId}`}
          onClick={() => void handlePrepareScan()}
        >
          {phase === 'preparing'
            ? t('library.metadataCatalogPreparing')
            : t('library.metadataCatalogScanBtn')}
        </button>
      )}

      {phase === 'confirm' && pendingPlan ? (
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
          onCancel={handleCancelConfirm}
        />
      ) : null}
    </span>
  );
}
