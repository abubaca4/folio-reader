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
  persistMetadataCatalogWithFallback,
  planMetadataCatalogScan,
  readRemoteMetadataCatalogWithFallback,
  runIncrementalMetadataCatalogScan,
  saveLocalMetadataCatalog,
} from '@/sync';
import { formatBytes } from '@/utils/formatBytes';

export interface MetadataCatalogScanControlProps {
  sourceId: string;
  sourceProvider?: BookSourceProvider | null;
  syncProvider?: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
  compact?: boolean;
  onStatusMessage?: (message: string) => void;
  onCatalogCompleted?: () => void;
}

type ScanPhase = 'idle' | 'preparing' | 'confirm' | 'scanning';

export function MetadataCatalogScanControl({
  sourceId,
  sourceProvider: explicitSourceProvider,
  syncProvider: explicitSyncProvider,
  fallbackSyncProvider: explicitFallbackSyncProvider,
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
    const ownSync = explicitSyncProvider ?? connStore.getSyncProvider(sourceId);
    const activeSyncId = connStore.getActiveSyncSourceId();
    const storeFallback =
      activeSyncId && activeSyncId !== sourceId ? connStore.getActiveSyncProvider() : null;
    const fallbackSync =
      explicitFallbackSyncProvider !== undefined ? explicitFallbackSyncProvider : storeFallback;
    return { src, ownSync, fallbackSync };
  };

  const handlePrepareScan = async () => {
    if (phase !== 'idle') return;
    const { src, ownSync, fallbackSync } = resolveProviders();
    if (!src) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('preparing');

    try {
      let existing = await getLocalMetadataCatalog(sourceId);
      if (!existing && (ownSync || fallbackSync)) {
        try {
          existing = await readRemoteMetadataCatalogWithFallback({
            sourceProvider: src,
            ownSyncProvider: ownSync,
            fallbackSyncProvider: fallbackSync,
          });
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
        let upToDatePersistedTo: 'source' | 'sync-provider' | 'local-only' | null = null;
        // Persist pruned/verified state if deletions occurred or catalog hasn't been written yet
        if (plan.prunedCount > 0 || !existing) {
          const updated = {
            schemaVersion: 1 as const,
            updatedAt: Date.now(),
            entries: plan.unchangedEntries,
          };
          await saveLocalMetadataCatalog(sourceId, updated);
          upToDatePersistedTo = await persistMetadataCatalogWithFallback({
            sourceProvider: src,
            catalog: updated,
            ownSyncProvider: ownSync,
            fallbackSyncProvider: fallbackSync,
          });
          notifyMetadataCatalogUpdated(sourceId);
          void connStore.persistCloudConfigForConnection(sourceId, {
            lastIndexedAt: updated.updatedAt,
            indexedCount: updated.entries.length,
          });
        }
        if (upToDatePersistedTo === 'local-only' && src.canWrite === false) {
          onStatusMessage?.(
            t('library.metadataCatalogReadOnlyLocalSaved', {
              scanned: '0',
              skipped: String(plan.unchangedEntries.length),
              total: String(plan.unchangedEntries.length),
            })
          );
        } else if (upToDatePersistedTo === 'sync-provider') {
          onStatusMessage?.(
            t('library.metadataCatalogSyncFallbackSaved', {
              scanned: '0',
              skipped: String(plan.unchangedEntries.length),
              total: String(plan.unchangedEntries.length),
            })
          );
        } else {
          onStatusMessage?.(
            t('library.metadataCatalogUpToDate', {
              total: String(plan.unchangedEntries.length),
            })
          );
        }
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
    const { src, ownSync, fallbackSync } = resolveProviders();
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
        syncProvider: ownSync,
        fallbackSyncProvider: fallbackSync,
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
      } else if (result.persistedTo === 'local-only') {
        onStatusMessage?.(
          t('library.metadataCatalogReadOnlyLocalSaved', {
            scanned: String(result.scannedCount),
            skipped: String(result.unchangedCount),
            total: String(result.catalog.entries.length),
          })
        );
      } else if (result.persistedTo === 'sync-provider') {
        onStatusMessage?.(
          t('library.metadataCatalogSyncFallbackSaved', {
            scanned: String(result.scannedCount),
            skipped: String(result.unchangedCount),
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

  const handleCancelScan = () => {
    abortRef.current?.abort();
  };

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
          onCancel={() => {
            setPhase('idle');
            setPendingPlan(null);
          }}
        />
      )}
    </>
  );
}
