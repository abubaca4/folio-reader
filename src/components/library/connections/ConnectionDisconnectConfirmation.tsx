import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useI18n } from '@/i18n';
import type { ConnectionState } from './connectionDialogTypes';
import type { useDisconnectConnection } from './useConnectionStatus';

export function ConnectionDisconnectConfirmation({
  connState,
  disconnect,
}: {
  connState: ConnectionState;
  disconnect: ReturnType<typeof useDisconnectConnection>;
}) {
  const { t } = useI18n();
  const { disconnectTarget, setDisconnectTarget, confirmDisconnect } = disconnect;
  if (!disconnectTarget) return null;
  return (
    <ConfirmDialog
      title={t('library.disconnect')}
      message={t(
        connState.activeSyncSourceId === disconnectTarget.sourceId
          ? 'library.disconnectSyncConfirm'
          : 'library.disconnectConfirm',
        { name: disconnectTarget.name }
      )}
      confirmLabel={t('library.disconnect')}
      cancelLabel={t('common.cancel')}
      confirmDanger
      onCancel={() => setDisconnectTarget(null)}
      onConfirm={confirmDisconnect}
    />
  );
}
