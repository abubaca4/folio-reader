import type { OneDriveConnectionConfig } from '@/storage/onedrive/config';
import { useI18n } from '@/i18n';
import { type DropboxConnectionConfig, type WebDavConnectionConfig } from '@/storage';
import { MetadataCatalogScanControl } from '../MetadataCatalogScanControl';
import type { ConnectionConfig, ConnectionStore } from './connectionDialogTypes';

export function ConnectionCatalogControls({
  conn,
  connStore,
  emitToast,
}: {
  conn: ConnectionConfig;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const handleToggleMetadataCatalog = (
    conn: DropboxConnectionConfig | WebDavConnectionConfig | OneDriveConnectionConfig,
    enabled: boolean
  ) => {
    // Applies locally, records the flag into synced settings so other
    // devices learn it through the active SyncProvider, and persists the
    // source's own cloud-config.
    void connStore.setMetadataCatalogEnabled(conn.sourceId, enabled);
  };

  return (
    <div class="cloud-conn-catalog-row">
      <label class="checkbox-row">
        <input
          type="checkbox"
          data-testid={`catalog-toggle-${conn.sourceId}`}
          checked={Boolean(conn.metadataCatalogEnabled)}
          onChange={(e) =>
            handleToggleMetadataCatalog(conn, (e.currentTarget as HTMLInputElement).checked)
          }
        />
        <span>{t('library.metadataCatalogToggle')}</span>
      </label>
      <div class="muted" style={{ fontSize: '0.75rem' }}>
        {t('library.metadataCatalogHint')}
      </div>
      {conn.metadataCatalogEnabled ? (
        <div style={{ marginTop: '6px' }}>
          <MetadataCatalogScanControl sourceId={conn.sourceId} onStatusMessage={emitToast} />
        </div>
      ) : null}
    </div>
  );
}
