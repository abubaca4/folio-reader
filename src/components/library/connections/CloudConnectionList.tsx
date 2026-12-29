import type { OneDriveConnectionConfig } from '@/storage/onedrive/config';
import { CloudIcon, DropboxIcon, WebDavServerIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { type DropboxConnectionConfig, type WebDavConnectionConfig } from '@/storage';
import type { ConnectionState, ConnectionConfig, DisconnectTarget } from './connectionDialogTypes';
import type { useSyncBackendSwitch } from './useSyncBackendSwitch';

function getWebDavHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

type ConnectionListProps = {
  connState: ConnectionState;
  authStatusMap: Record<string, boolean>;
  switching: ReturnType<typeof useSyncBackendSwitch>;
  openAddConnectionView: () => void;
} & ConnectionCardActions;

type ConnectionCardActions = {
  oneDriveAuthBusy: boolean;
  openEditDropboxForm: (conn: DropboxConnectionConfig) => void;
  openEditOneDriveForm: (conn: OneDriveConnectionConfig) => void;
  openEditWebDavForm: (conn: WebDavConnectionConfig) => void;
  setDisconnectTarget: (target: DisconnectTarget) => void;
};
export function CloudConnectionList({
  connState,
  authStatusMap,
  switching,
  openAddConnectionView,
  ...actions
}: ConnectionListProps) {
  const { t } = useI18n();
  return (
    <>
      <ConnectionToolbar
        connState={connState}
        switching={switching}
        openAddConnectionView={openAddConnectionView}
      />
      {connState.connections.length === 0 ? (
        <p class="muted" style={{ fontSize: '0.86rem', margin: '0 0 10px' }}>
          {t('library.noCloudSources')}
        </p>
      ) : (
        <ul class="cloud-connections-list">
          {connState.connections.map((conn) => (
            <ConnectionCard
              key={conn.sourceId}
              conn={conn}
              t={t}
              isAuthed={authStatusMap[conn.sourceId] ?? false}
              {...actions}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function ConnectionToolbar({
  connState,
  switching,
  openAddConnectionView,
}: Pick<ConnectionListProps, 'connState' | 'switching' | 'openAddConnectionView'>) {
  const { t } = useI18n();
  const { syncSelectRef, syncActionBusy, handleRequestSyncBackendChange } = switching;
  return (
    <div class="cloud-conn-toolbar">
      <label class="settings-field cloud-conn-toolbar-field">
        <span class="muted" style={{ fontSize: '0.82rem' }}>
          {t('library.syncBackendLabel')}
        </span>
        <select
          ref={syncSelectRef}
          class="select-control"
          data-testid="drawer-sync-backend-select"
          disabled={syncActionBusy}
          value={connState.activeSyncSourceId ?? ''}
          onChange={(e) => {
            const val = (e.target as HTMLSelectElement).value;
            void handleRequestSyncBackendChange(val || null);
          }}
        >
          <option value="">{t('library.syncBackendNone')}</option>
          {connState.connections.map((conn) => (
            <option key={conn.sourceId} value={conn.sourceId}>
              {conn.displayName}
              {conn.providerType === 'dropbox'
                ? ` (${conn.accountId?.replace(/^dbid:/, '') ?? conn.accountLabel ?? conn.sourceId})`
                : conn.providerType === 'webdav'
                  ? ` (${getWebDavHostLabel(conn.baseUrl)})`
                  : ''}
            </option>
          ))}
        </select>
      </label>

      <button
        type="button"
        class="primary-btn cloud-conn-add-btn"
        data-testid="add-connection-btn"
        onClick={openAddConnectionView}
      >
        + {t('library.addConnection')}
      </button>
    </div>
  );
}

function ConnectionCard({
  conn,
  t,
  isAuthed,
  ...actions
}: ConnectionCardActions & ConnectionCardProps & { isAuthed: boolean }) {
  return (
    <li class="cloud-conn-card" data-testid={`conn-card-${conn.sourceId}`}>
      <ConnectionCardHeader conn={conn} t={t} />
      <ConnectionCardDetails conn={conn} t={t} isAuthed={isAuthed} />
      <ConnectionCardButtons conn={conn} t={t} {...actions} />
    </li>
  );
}

type ConnectionCardProps = { conn: ConnectionConfig; t: ReturnType<typeof useI18n>['t'] };

function ConnectionCardHeader({ conn, t }: ConnectionCardProps) {
  const isWebDav = conn.providerType === 'webdav';
  const isDropbox = conn.providerType === 'dropbox';
  const isOneDrive = conn.providerType === 'onedrive';
  const oneDriveBooksRoot = isOneDrive ? (conn.booksRoot ?? 'drive') : undefined;
  const oneDriveReadOnly = isOneDrive && oneDriveBooksRoot === 'drive' && !conn.canWriteBooks;
  return (
    <div class="cloud-conn-header">
      <span class="cloud-conn-name">
        {isWebDav ? (
          <WebDavServerIcon className="ui-icon" />
        ) : isDropbox ? (
          <DropboxIcon className="ui-icon" />
        ) : (
          <CloudIcon className="ui-icon" />
        )}
        <span>{conn.displayName}</span>
      </span>
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          flexWrap: 'wrap',
        }}
      >
        <span class="provider-capability-badge">{t('library.capabilityBooksSync')}</span>
        {(oneDriveReadOnly || (isWebDav && conn.readOnly)) && (
          <span class="badge" data-testid={`conn-readonly-badge-${conn.sourceId}`}>
            {t(isOneDrive ? 'library.onedriveBooksReadOnly' : 'library.webdavReadOnlyBadge')}
          </span>
        )}
      </span>
    </div>
  );
}

function ConnectionCardDetails({ conn, isAuthed, t }: ConnectionCardProps & { isAuthed: boolean }) {
  const isWebDav = conn.providerType === 'webdav';
  const isDropbox = conn.providerType === 'dropbox';
  const isOneDrive = conn.providerType === 'onedrive';
  const oneDriveBooksRoot = isOneDrive ? (conn.booksRoot ?? 'drive') : undefined;
  return (
    <div class="muted" style={{ fontSize: '0.8rem', overflowWrap: 'anywhere' }}>
      {isWebDav ? (
        <WebDavConnectionDetails conn={conn} />
      ) : (
        <>
          {isAuthed ? t('library.connected') : t('library.connect')}
          {isDropbox && (conn.accountId || conn.accountLabel)
            ? ` • ${conn.accountId?.replace(/^dbid:/, '') ?? conn.accountLabel}`
            : ''}
          {oneDriveBooksRoot &&
            ` • ${t(oneDriveBooksRoot === 'app' ? 'library.onedriveBooksRootApp' : 'library.onedriveBooksRootDrive')}`}
          {conn.booksSubfolder ? ` • /${conn.booksSubfolder}` : ''}
        </>
      )}
    </div>
  );
}

function ConnectionCardButtons({
  conn,
  t,
  oneDriveAuthBusy,
  openEditDropboxForm,
  openEditOneDriveForm,
  openEditWebDavForm,
  setDisconnectTarget,
}: ConnectionCardActions & ConnectionCardProps) {
  const isWebDav = conn.providerType === 'webdav';
  const isDropbox = conn.providerType === 'dropbox';
  const isOneDrive = conn.providerType === 'onedrive';
  return (
    <div class="cloud-conn-actions">
      {isWebDav ? (
        <button
          type="button"
          class="nav-btn"
          data-testid={`edit-webdav-${conn.sourceId}`}
          style={{ fontSize: '0.8rem', padding: '4px 10px' }}
          onClick={() => openEditWebDavForm(conn)}
        >
          {t('library.edit')}
        </button>
      ) : isDropbox ? (
        <>
          <button
            type="button"
            class="nav-btn"
            data-testid={`edit-dropbox-${conn.sourceId}`}
            style={{ fontSize: '0.8rem', padding: '4px 10px' }}
            onClick={() => openEditDropboxForm(conn)}
          >
            {t('library.edit')}
          </button>
        </>
      ) : isOneDrive ? (
        <button
          type="button"
          class="nav-btn"
          data-testid={`edit-onedrive-${conn.sourceId}`}
          style={{ fontSize: '0.8rem', padding: '4px 10px' }}
          disabled={oneDriveAuthBusy}
          onClick={() => openEditOneDriveForm(conn)}
        >
          {t('library.edit')}
        </button>
      ) : null}
      <button
        type="button"
        class="nav-btn"
        data-testid={`remove-conn-${conn.sourceId}`}
        style={{ fontSize: '0.8rem', padding: '4px 10px' }}
        onClick={() =>
          setDisconnectTarget({
            sourceId: conn.sourceId,
            name: conn.displayName,
          })
        }
      >
        {t('library.disconnect')}
      </button>
    </div>
  );
}

function WebDavConnectionDetails({ conn }: { conn: WebDavConnectionConfig }) {
  return (
    <>
      {getWebDavHostLabel(conn.baseUrl)}
      {conn.auth.type === 'basic' && conn.auth.username ? ` • ${conn.auth.username}` : ''}
      {conn.booksRootPath ? ` • /${conn.booksRootPath}` : ''}
    </>
  );
}
