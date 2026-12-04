import { useEffect } from 'preact/hooks';
import { useOverlayBackHandler } from '@/router/overlayHistory';

export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  confirmDanger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Accessible confirmation modal dialog protected by backdrop click and Escape cancellation.
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  confirmDanger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useOverlayBackHandler(true, onCancel);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="confirm-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div class="modal-dialog card confirm-modal-dialog">
        <div class="modal-header-row">
          <strong>{title}</strong>
          <button
            type="button"
            class="nav-btn"
            aria-label={cancelLabel}
            onClick={onCancel}
          >
            ×
          </button>
        </div>
        <p class="confirm-dialog-message">{message}</p>
        <div class="jump-actions">
          <button
            type="button"
            class="nav-btn"
            data-testid="confirm-dialog-cancel"
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            class={confirmDanger ? 'danger-btn' : 'primary-btn'}
            data-testid="confirm-dialog-confirm"
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
