import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getConnectionStore, normalizeCachedDirectoryPath, useCloudConnections } from '@/storage';
import { type BookSourceProvider } from '@/storage/providers';
import {
  getLocalMetadataCatalog,
  type MetadataCatalogEntry,
  type MetadataCatalogFile,
  subscribeMetadataCatalogUpdated,
  syncRemoteMetadataCatalogIfNeeded,
} from '@/sync';

export function useCloudBrowserCatalog(sourceProviderRef: { current: BookSourceProvider }) {
  const sourceId = sourceProviderRef.current.sourceId;
  const [connState] = useCloudConnections();
  const connConfig = connState.connections.find((c) => c.sourceId === sourceId);
  const metadataCatalogEnabled = Boolean(connConfig?.metadataCatalogEnabled);
  const [metadataCatalog, setMetadataCatalog] = useState<MetadataCatalogFile | null>(null);
  const [catalogStatusMsg, setCatalogStatusMsg] = useState<string | null>(null);
  const checkedRemoteConfigSourceRef = useRef<string | null>(null);
  const syncedCatalogStateRef = useRef<{ key: string; inFlight: boolean }>({
    key: '',
    inFlight: false,
  });

  // Cross-device auto-apply + catalog load from IndexedDB (runs at most once per account open/switch)
  useEffect(() => {
    let active = true;
    const syncStore = getConnectionStore();
    if (syncedCatalogStateRef.current.key.split(':')[0] !== sourceId) {
      syncedCatalogStateRef.current = { key: '', inFlight: false };
    }

    const syncCatalog = async () => {
      let remoteConfigLastIndexedAt: number | null | undefined;
      let performedRemoteConfigCheck = false;
      if (checkedRemoteConfigSourceRef.current !== sourceId) {
        checkedRemoteConfigSourceRef.current = sourceId;
        performedRemoteConfigCheck = true;
        const cfgRes = await syncStore
          .applyRemoteCloudConfig(sourceId, { allowAutoApplySubfolder: false })
          .catch(() => ({ found: false, remoteConfig: undefined }));
        if (!active) return;
        remoteConfigLastIndexedAt = cfgRes.remoteConfig?.metadataCatalog.lastIndexedAt ?? null;
      }

      const effectiveEnabled =
        Boolean(syncStore.getConnection(sourceId)?.metadataCatalogEnabled) ||
        metadataCatalogEnabled;
      if (!effectiveEnabled) {
        if (active) setMetadataCatalog(null);
        return;
      }

      const local = await getLocalMetadataCatalog(sourceId).catch(() => null);
      if (!active) return;
      if (local) {
        setMetadataCatalog(local);
      }

      const synced = await syncCatalogFromProvider({
        sourceProviderRef,
        sourceId,
        syncStore,
        syncState: syncedCatalogStateRef,
        local,
        remoteConfigLastIndexedAt,
        performedRemoteConfigCheck,
      });
      if (active && synced) setMetadataCatalog(synced);
    };

    void syncCatalog();
    const unsub = subscribeMetadataCatalogUpdated((updatedSourceId) => {
      if (updatedSourceId === sourceId) {
        void getLocalMetadataCatalog(sourceId)
          .then((local) => {
            if (active) setMetadataCatalog(local);
          })
          .catch(() => {});
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, [sourceId, metadataCatalogEnabled, sourceProviderRef]);

  const hasIndexedCatalog =
    metadataCatalogEnabled && Boolean(metadataCatalog && metadataCatalog.entries.length > 0);
  const catalogByLowerPath = useMemo(() => {
    const map = new Map<string, MetadataCatalogEntry>();
    if (!metadataCatalogEnabled || !metadataCatalog) return map;
    for (const item of metadataCatalog.entries) {
      map.set(normalizeCachedDirectoryPath(item.path).toLowerCase(), item);
    }
    return map;
  }, [metadataCatalogEnabled, metadataCatalog]);

  return {
    metadataCatalog,
    metadataCatalogEnabled,
    hasIndexedCatalog,
    catalogByLowerPath,
    catalogStatusMsg,
    setCatalogStatusMsg,
  };
}

async function syncCatalogFromProvider({
  sourceProviderRef,
  sourceId,
  syncStore,
  syncState,
  local,
  remoteConfigLastIndexedAt,
  performedRemoteConfigCheck,
}: {
  sourceProviderRef: { current: BookSourceProvider };
  sourceId: string;
  syncStore: ReturnType<typeof getConnectionStore>;
  syncState: { current: { key: string; inFlight: boolean } };
  local: MetadataCatalogFile | null;
  remoteConfigLastIndexedAt: number | null | undefined;
  performedRemoteConfigCheck: boolean;
}) {
  const syncKey = `${sourceId}:enabled`;
  if (syncState.current.inFlight || syncState.current.key === syncKey) {
    return;
  }
  syncState.current = { key: syncKey, inFlight: true };
  try {
    const currentProv = sourceProviderRef.current;
    const ownSync = syncStore.getSyncProvider(sourceId);
    const activeSyncId = syncStore.getActiveSyncSourceId();
    const fallbackSync =
      activeSyncId && activeSyncId !== sourceId ? syncStore.getActiveSyncProvider() : null;
    const synced = await syncRemoteMetadataCatalogIfNeeded({
      sourceProvider: currentProv,
      syncProvider: ownSync,
      fallbackSyncProvider: fallbackSync,
      localCatalog: local,
      remoteConfigLastIndexedAt,
      skipCloudConfigCheck: performedRemoteConfigCheck,
    }).catch(() => local);
    return synced;
  } finally {
    syncState.current.inFlight = false;
  }
}
