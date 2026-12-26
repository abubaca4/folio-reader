import { render } from 'preact';
import { t } from '@/i18n';
import { guardUpdateInput } from './guardUpdateInput';
import type { UpdateProgress, UpdateState } from './observeUpdate';
import './updateDialog.css';

function UpdatePanel({ progress }: { progress?: UpdateProgress }) {
  return (
    <>
      <h2 id="pwa-update-title" tabIndex={-1}>
        {t('pwa.update.title')}
      </h2>
      <p id="pwa-update-description">{t('pwa.update.reload')}</p>
      <progress
        aria-label={t('pwa.update.progress')}
        max={progress?.total}
        value={progress?.completed}
      />
      {progress && <p class="pwa-update-count">{t('pwa.update.files', { ...progress })}</p>}
    </>
  );
}

function openDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else {
    dialog.classList.add('pwa-update-dialog-fallback');
    dialog.setAttribute('open', '');
  }
  dialog.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
}

export function createUpdateDialog(app: HTMLElement) {
  const dialog = document.createElement('dialog');
  dialog.className = 'pwa-update-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'pwa-update-title');
  dialog.setAttribute('aria-describedby', 'pwa-update-description');
  dialog.addEventListener('cancel', (event) => event.preventDefault());

  let active = false;
  let previousFocus: Element | null;
  let wasInert = false;
  const guard = guardUpdateInput(() => active);

  // Parser prompts are native dialogs appended to body. If one opens after the
  // update dialog, bring the update back to the top without closing the prompt.
  const observer = new MutationObserver((records) => {
    const addedPrompt = records.some((record) =>
      Array.from(record.addedNodes).some(
        (node) => node instanceof HTMLDialogElement && node !== dialog && node.open
      )
    );
    if (!addedPrompt || typeof dialog.showModal !== 'function') return;
    dialog.close();
    openDialog(dialog);
  });

  function show(state: UpdateState) {
    if (state === null) {
      if (!active) return;
      observer.disconnect();
      active = false;
      guard.unlock();
      app.inert = wasInert;
      dialog.close?.();
      dialog.removeAttribute('open');
      render(null, dialog);
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
      return;
    }

    render(<UpdatePanel progress={state === 'installing' ? undefined : state} />, dialog);
    if (active) return;
    active = true;
    guard.lock();
    wasInert = app.inert;
    previousFocus = document.activeElement;
    app.inert = true;
    document.body.append(dialog);
    openDialog(dialog);
    observer.observe(document.body, { childList: true });
  }

  return {
    show,
    dispose() {
      show(null);
      guard.dispose();
    },
  };
}
