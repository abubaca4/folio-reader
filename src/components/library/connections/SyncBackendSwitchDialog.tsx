import { useI18n } from '@/i18n';
import type { useSyncBackendSwitch } from './useSyncBackendSwitch';
import type { ConnectionStore } from './connectionDialogTypes';

const syncSwitchOptions = {
  'empty-remote': [
    {
      strategy: 'upload-local',
      testId: 'sync-switch-upload-local-btn',
      label: 'library.switchSyncUploadLocalBtn',
      hint: 'library.switchSyncUploadLocalHint',
    },
    {
      strategy: 'start-empty',
      testId: 'sync-switch-start-empty-btn',
      label: 'library.switchSyncStartEmptyBtn',
      hint: 'library.switchSyncStartEmptyHint',
    },
  ],
  'populated-remote': [
    {
      strategy: 'merge',
      testId: 'sync-switch-merge-btn',
      label: 'library.switchSyncMergeBtn',
      hint: 'library.switchSyncMergeHint',
    },
    {
      strategy: 'use-local',
      testId: 'sync-switch-use-local-btn',
      label: 'library.switchSyncUseLocalBtn',
      hint: 'library.switchSyncUseLocalHint',
    },
    {
      strategy: 'use-cloud',
      testId: 'sync-switch-use-cloud-btn',
      label: 'library.switchSyncUseCloudBtn',
      hint: 'library.switchSyncUseCloudHint',
    },
  ],
} as const;

export function SyncBackendSwitchDialog({
  switching,
  connStore,
}: {
  switching: ReturnType<typeof useSyncBackendSwitch>;
  connStore: ConnectionStore;
}) {
  const { t } = useI18n();
  const { pendingSwitch, syncActionBusy, cancelPendingSwitch, handleConfirmPendingSwitch } =
    switching;
  if (!pendingSwitch) return null;
  const pendingTargetConn = connStore.getConnection(pendingSwitch.targetId);
  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.switchSyncTitle')}
      data-testid="sync-switch-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget && !syncActionBusy) cancelPendingSwitch();
      }}
    >
      <div class="modal-dialog card confirm-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('library.switchSyncTitle')}</strong>
          <button
            type="button"
            class="nav-btn"
            aria-label={t('common.cancel')}
            disabled={syncActionBusy}
            onClick={cancelPendingSwitch}
          >
            ×
          </button>
        </div>
        <p class="confirm-dialog-message">
          {t(
            pendingSwitch.mode === 'empty-remote'
              ? 'library.switchSyncBodyEmptyRemote'
              : 'library.switchSyncBodyPopulatedRemote',
            {
              target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
            }
          )}
        </p>
        <div class="sync-switch-actions">
          {syncSwitchOptions[pendingSwitch.mode].map((option, index) => (
            <div key={option.strategy}>
              <button
                type="button"
                class={index === 0 ? 'primary-btn' : 'nav-btn'}
                style={{ width: '100%', textAlign: 'left' }}
                data-testid={option.testId}
                disabled={syncActionBusy}
                onClick={() => void handleConfirmPendingSwitch(option.strategy)}
              >
                {t(option.label)}
              </button>
              <p class="sync-switch-option-hint">
                {t(option.hint, {
                  target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                })}
              </p>
            </div>
          ))}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
            <button
              type="button"
              class="nav-btn"
              data-testid="sync-switch-cancel-btn"
              disabled={syncActionBusy}
              onClick={cancelPendingSwitch}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
