import './promptDialog.css';

export function createPromptDialog(titleId: string): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = 'encoding-dialog';
  dialog.setAttribute('aria-labelledby', titleId);
  return dialog;
}
