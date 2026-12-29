import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { getConnectionStore, type SyncProvider } from '@/storage';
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

import type { BookSourceProvider } from '@/storage/providers';

type ScanPhase = 'idle' | 'preparing' | 'confirm' | 'scanning';

export interface CatalogScanOptions {
  sourceId: string;
  sourceProvider?: BookSourceProvider | null;
  syncProvider?: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
  onStatusMessage?: (message: string) => void;
  onCatalogCompleted?: () => void;
}

export function useCatalogScan(options: CatalogScanOptions) {
  const { sourceId, onStatusMessage, onCatalogCompleted } = options;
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

  const begin = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    return controller;
  };

  const handlePrepareScan = async () => {
    if (phase !== 'idle') return;
    const resolved = resolveProviders(options, connStore);
    const { src } = resolved;
    if (!src) return;
    const providers = { ...resolved, src };

    const controller = begin();
    setPhase('preparing');

    try {
      const prepared = await prepareCatalog(sourceId, providers, controller.signal, connStore);
      if (!prepared) {
        setPhase('idle');
        return;
      }
      if (prepared.plan.toScanFiles.length === 0) {
        onStatusMessage?.(upToDateMessage(t, prepared, src));
        onCatalogCompleted?.();
        setPhase('idle');
        return;
      }
      setPendingPlan(prepared.plan);
      setPhase('confirm');
    } catch (err) {
      setPhase('idle');
      if (err instanceof DOMException && err.name === 'AbortError') return;
      onStatusMessage?.(catalogErrorMessage(t, err));
    }
  };

  const cancelConfirmation = () => {
    setPhase('idle');
    setPendingPlan(null);
  };

  const handleConfirmScan = async () => {
    const plan = pendingPlan;
    if (!plan) {
      setPhase('idle');
      return;
    }
    const { src, ownSync, fallbackSync } = resolveProviders(options, connStore);
    if (!src) return cancelConfirmation();

    const controller = begin();
    setPhase('scanning');
    setProgress({ done: 0, total: plan.toScanFiles.length, currentFileName: '' });

    try {
      const result = await scanCatalog(
        sourceId,
        { src, ownSync, fallbackSync },
        plan,
        controller.signal,
        setProgress,
        connStore
      );
      onStatusMessage?.(scanResultMessage(t, result));
      onCatalogCompleted?.();
    } catch (err) {
      onStatusMessage?.(catalogErrorMessage(t, err));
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

  return {
    phase,
    pendingPlan,
    progress,
    handlePrepareScan,
    handleConfirmScan,
    handleCancelScan,
    cancelConfirmation,
  };
}

interface CatalogProviders {
  src: BookSourceProvider;
  ownSync: SyncProvider | null;
  fallbackSync: SyncProvider | null;
}

async function restoreCatalog(sourceId: string, { src, ownSync, fallbackSync }: CatalogProviders) {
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

  return existing;
}

async function persistUnchangedCatalog(
  sourceId: string,
  { src, ownSync, fallbackSync }: CatalogProviders,
  plan: MetadataCatalogDiffPlan,
  connStore: ReturnType<typeof getConnectionStore>
) {
  const updated = {
    schemaVersion: 1 as const,
    updatedAt: Date.now(),
    entries: plan.unchangedEntries,
  };
  await saveLocalMetadataCatalog(sourceId, updated);
  const persistedTo = await persistMetadataCatalogWithFallback({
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
  return persistedTo;
}

async function prepareCatalog(
  sourceId: string,
  providers: CatalogProviders,
  signal: AbortSignal,
  connStore: ReturnType<typeof getConnectionStore>
) {
  const existing = await restoreCatalog(sourceId, providers);

  const remoteBooks = await listCloudTreeBookFiles(providers.src, signal);
  if (signal.aborted) return null;

  const plan = planMetadataCatalogScan(remoteBooks, existing?.entries ?? []);
  const persistedTo =
    plan.toScanFiles.length === 0 && (plan.prunedCount > 0 || !existing)
      ? await persistUnchangedCatalog(sourceId, providers, plan, connStore)
      : null;

  return { plan, persistedTo };
}

function upToDateMessage(
  t: ReturnType<typeof useI18n>['t'],
  { plan, persistedTo }: NonNullable<Awaited<ReturnType<typeof prepareCatalog>>>,
  src: BookSourceProvider
) {
  const total = String(plan.unchangedEntries.length);
  if (persistedTo === 'local-only' && src.canWrite === false) {
    return t('library.metadataCatalogReadOnlyLocalSaved', { scanned: '0', skipped: total, total });
  }
  if (persistedTo === 'sync-provider') {
    return t('library.metadataCatalogSyncFallbackSaved', { scanned: '0', skipped: total, total });
  }
  return t('library.metadataCatalogUpToDate', { total });
}

function scanResultMessage(
  t: ReturnType<typeof useI18n>['t'],
  result: Awaited<ReturnType<typeof runIncrementalMetadataCatalogScan>>
) {
  const total = String(result.catalog.entries.length);
  const scanned = String(result.scannedCount);
  if (result.cancelled) {
    return t('library.metadataCatalogCancelled', { scanned, total });
  }
  const key =
    result.persistedTo === 'local-only'
      ? 'library.metadataCatalogReadOnlyLocalSaved'
      : result.persistedTo === 'sync-provider'
        ? 'library.metadataCatalogSyncFallbackSaved'
        : 'library.metadataCatalogDone';
  return t(key, { scanned, skipped: String(result.unchangedCount), total });
}

function catalogErrorMessage(t: ReturnType<typeof useI18n>['t'], error: unknown) {
  return t('library.metadataCatalogError', {
    message: error instanceof Error ? error.message : String(error),
  });
}

function resolveProviders(
  {
    sourceId,
    sourceProvider: explicitSourceProvider,
    syncProvider: explicitSyncProvider,
    fallbackSyncProvider: explicitFallbackSyncProvider,
  }: CatalogScanOptions,
  connStore: ReturnType<typeof getConnectionStore>
) {
  const src = explicitSourceProvider ?? connStore.getBookSourceProvider(sourceId) ?? null;
  const ownSync = explicitSyncProvider ?? connStore.getSyncProvider(sourceId);
  const activeSyncId = connStore.getActiveSyncSourceId();
  const storeFallback =
    activeSyncId && activeSyncId !== sourceId ? connStore.getActiveSyncProvider() : null;
  const fallbackSync =
    explicitFallbackSyncProvider !== undefined ? explicitFallbackSyncProvider : storeFallback;
  return { src, ownSync, fallbackSync };
}

async function scanCatalog(
  sourceId: string,
  { src, ownSync, fallbackSync }: CatalogProviders,
  plan: MetadataCatalogDiffPlan,
  signal: AbortSignal,
  onProgress: (progress: MetadataCatalogScanProgress) => void,
  connStore: ReturnType<typeof getConnectionStore>
) {
  const result = await runIncrementalMetadataCatalogScan({
    sourceProvider: src,
    syncProvider: ownSync,
    fallbackSyncProvider: fallbackSync,
    plan,
    signal: signal,
    onProgress,
  });
  void connStore.persistCloudConfigForConnection(sourceId, {
    lastIndexedAt: result.catalog.updatedAt,
    indexedCount: result.catalog.entries.length,
  });

  return result;
}
