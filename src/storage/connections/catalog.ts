import type { MetadataCatalogSourceFlag } from '@/types/reader';
import type {
  ConnectionStore,
  DropboxConnectionConfig,
  WebDavConnectionConfig,
} from '../connectionStore';
import {
  type CloudConfigFile,
  computeCatalogSourceKey,
  parseCloudConfigJson,
  serializeCloudConfigJson,
} from '../cloudConfig';
import { loadSyncedSettings, recordMetadataCatalogSourceFlag } from '../settingsStore';
import type { BookSourceProvider, CatalogSourceIdentity } from '../providers';

export class ConnectionCatalog {
  constructor(
    private readonly store: ConnectionStore,
    private readonly getProviderInstance: (sourceId: string) => BookSourceProvider | undefined,
    private readonly now: () => number
  ) {}

  async applyRemoteCloudConfig(
    sourceId: string,
    options?: { allowAutoApplySubfolder?: boolean }
  ): Promise<{
    found: boolean;
    appliedSubfolder?: string;
    remoteConfig?: ReturnType<typeof parseCloudConfigJson>;
  }> {
    const provider = this.store.getBookSourceProvider(sourceId);
    if (!provider?.readCloudConfigFile) {
      return { found: false };
    }
    try {
      const raw = await provider.readCloudConfigFile();
      const remoteCfg = parseCloudConfigJson(raw);
      const conn = this.store.getConnection(sourceId);
      if (!remoteCfg || !conn || this.store.getBookSourceProvider(sourceId) !== provider) {
        return { found: false };
      }

      const appliedSubfolder =
        conn.providerType === 'onedrive'
          ? undefined
          : this.applySourceConfig(conn, remoteCfg, options?.allowAutoApplySubfolder);
      return { found: true, appliedSubfolder, remoteConfig: remoteCfg };
    } catch {
      return { found: false };
    }
  }

  private applySourceConfig(
    conn: DropboxConnectionConfig | WebDavConnectionConfig,
    remote: CloudConfigFile,
    allowAutoApplySubfolder?: boolean
  ): string | undefined {
    const currentSubfolder =
      conn.providerType === 'dropbox' ? conn.booksSubfolder : conn.booksRootPath;
    const appliedSubfolder =
      allowAutoApplySubfolder && !currentSubfolder.trim()
        ? remote.booksSubfolder || undefined
        : undefined;
    const nextSubfolder = appliedSubfolder ?? currentSubfolder;
    const currentEnabled = Boolean(conn.metadataCatalogEnabled);
    const metadataCatalogEnabled = this.resolveCatalogFlagFromRemoteConfig(
      conn.sourceId,
      nextSubfolder,
      currentEnabled,
      remote
    );
    if (!appliedSubfolder && currentEnabled === metadataCatalogEnabled) return undefined;
    if (conn.providerType === 'dropbox') {
      this.store.upsertDropboxConnection({
        sourceId: conn.sourceId,
        booksSubfolder: nextSubfolder,
        displayName: appliedSubfolder ? `Dropbox (${nextSubfolder})` : conn.displayName,
        metadataCatalogEnabled,
      });
    } else {
      this.store.upsertWebDavConnection({
        sourceId: conn.sourceId,
        baseUrl: conn.baseUrl,
        booksRootPath: nextSubfolder,
        metadataCatalogEnabled,
      });
    }
    return appliedSubfolder;
  }

  /** Stable cross-device catalog key for a connection (same identity the catalog sync paths use). */
  private catalogSourceKeyForConnection(sourceId: string, booksSubfolder?: string): string | null {
    const provider = this.getProviderInstance(sourceId);
    if (!provider) return null;
    try {
      const identity: CatalogSourceIdentity =
        typeof (provider as BookSourceProvider).getCatalogSourceIdentity === 'function'
          ? (provider as BookSourceProvider).getCatalogSourceIdentity!()
          : {
              providerType: provider.providerType,
              accountIdOrUrl: provider.getAccountLabel?.() || provider.sourceId,
              booksSubfolder: '',
            };
      return computeCatalogSourceKey({
        ...identity,
        booksSubfolder: booksSubfolder ?? identity.booksSubfolder,
      });
    } catch {
      return null;
    }
  }

  private resolveCatalogFlagFromRemoteConfig(
    sourceId: string,
    booksSubfolder: string,
    currentEnabled: boolean,
    remote: NonNullable<ReturnType<typeof parseCloudConfigJson>>
  ): boolean {
    const key = this.catalogSourceKeyForConnection(sourceId, booksSubfolder);
    if (!key) return currentEnabled;

    const existing = loadSyncedSettings().metadataCatalogSources?.[key];
    const configKey = this.catalogSourceKeyForConnection(sourceId, remote.booksSubfolder);
    const remoteUpdatedAt = Math.max(0, Math.floor(remote.updatedAt));
    if (key !== configKey || (existing && existing.updatedAt >= remoteUpdatedAt)) {
      return existing?.enabled ?? currentEnabled;
    }

    const enabled = remote.metadataCatalog.enabled;
    if (existing || enabled !== currentEnabled) {
      recordMetadataCatalogSourceFlag(key, enabled, remoteUpdatedAt);
    }
    return enabled;
  }

  /**
   * Toggle the extended metadata catalog for one connection: applies the
   * flag locally, records it in synced settings (so the status reaches
   * other devices through the active SyncProvider on the next settings
   * sync), and persists the source's own cloud-config as before.
   */
  async setMetadataCatalogEnabled(sourceId: string, enabled: boolean): Promise<void> {
    const conn = this.store.getConnection(sourceId);
    if (!conn) return;
    if (conn.providerType === 'webdav') {
      this.store.upsertWebDavConnection({
        sourceId,
        baseUrl: conn.baseUrl,
        metadataCatalogEnabled: enabled,
      });
    } else if (conn.providerType === 'dropbox') {
      this.store.upsertDropboxConnection({ sourceId, metadataCatalogEnabled: enabled });
    } else {
      const outcome = await this.store.updateOneDriveConnection({
        sourceId,
        booksRoot: conn.booksRoot ?? 'drive',
        booksSubfolder: conn.booksSubfolder,
        canWriteBooks: conn.canWriteBooks === true,
        metadataCatalogEnabled: enabled,
      });
      if (outcome !== 'saved') return;
    }
    const key = this.catalogSourceKeyForConnection(sourceId);
    if (key) {
      recordMetadataCatalogSourceFlag(key, enabled, this.now());
    }
    void this.store.persistCloudConfigForConnection(sourceId);
  }

  /**
   * Applies metadata-catalog enable flags carried by synced settings to
   * matching local connections. Invoked after settings pulls and at startup,
   * so a toggle made on any device enables (or disables) the catalog on
   * every device sharing the same sync backend without having to open that
   * source's cloud browser or its cloud-config first.
   */
  applyMetadataCatalogFlags(flags: Record<string, MetadataCatalogSourceFlag> | undefined): void {
    if (!flags) return;
    for (const conn of this.store.getState().connections) {
      const key = this.catalogSourceKeyForConnection(conn.sourceId);
      if (!key) continue;
      const entry = flags[key];
      if (!entry || Boolean(conn.metadataCatalogEnabled) === entry.enabled) continue;
      if (conn.providerType === 'webdav') {
        this.store.upsertWebDavConnection({
          sourceId: conn.sourceId,
          baseUrl: conn.baseUrl,
          metadataCatalogEnabled: entry.enabled,
        });
      } else if (conn.providerType === 'dropbox') {
        this.store.upsertDropboxConnection({
          sourceId: conn.sourceId,
          metadataCatalogEnabled: entry.enabled,
        });
      } else {
        void this.store
          .updateOneDriveConnection({
            sourceId: conn.sourceId,
            booksRoot: conn.booksRoot ?? 'drive',
            booksSubfolder: conn.booksSubfolder,
            canWriteBooks: conn.canWriteBooks === true,
            metadataCatalogEnabled: entry.enabled,
          })
          .catch(() => {
            /* Applied again on the next settings pull. */
          });
      }
      void this.store.persistCloudConfigForConnection(conn.sourceId);
    }
  }

  /**
   * Persists `cloud-config.json` to the provider (never moving/renaming cloud folders
   * and silently skipping read-only shares).
   */
  async persistCloudConfigForConnection(
    sourceId: string,
    catalogStats?: { lastIndexedAt?: number; indexedCount?: number }
  ): Promise<boolean> {
    const conn = this.store.getConnection(sourceId);
    const provider = this.store.getBookSourceProvider(sourceId);
    if (
      !conn ||
      conn.providerType === 'onedrive' ||
      (conn.providerType === 'webdav' && conn.readOnly) ||
      provider?.canWrite === false ||
      !provider?.writeCloudConfigFile
    ) {
      return false;
    }
    try {
      const bytes = serializeCloudConfigJson({
        schemaVersion: 1,
        booksSubfolder: conn.providerType === 'dropbox' ? conn.booksSubfolder : conn.booksRootPath,
        metadataCatalog: {
          enabled: Boolean(conn.metadataCatalogEnabled),
          lastIndexedAt: catalogStats?.lastIndexedAt,
          indexedCount: catalogStats?.indexedCount,
        },
        updatedAt: this.now(),
      });
      await provider.writeCloudConfigFile(bytes);
      return true;
    } catch {
      // Read-only shares or offline clouds silently skip remote config write.
      return false;
    }
  }
}
