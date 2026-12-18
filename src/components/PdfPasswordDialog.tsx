import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@/i18n';
import './PdfPasswordDialog.css';

export interface PdfPasswordRequest {
  fileName: string;
  incorrect?: boolean;
}

// Shown only when PDF.js rejects a document as password protected; an empty
// submission is a real attempt (owner-restricted files may expect it).
export function PdfPasswordDialog({
  fileName,
  incorrect,
  finish,
}: PdfPasswordRequest & {
  finish: (password?: string) => void;
}) {
  const [password, setPassword] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        // Read the DOM value so a just-typed password is never lost to a
        // not-yet-flushed state update.
        finish(input.current?.value ?? password);
      }}
    >
      <strong id="pdf-password-title">
        {t('pdf.passwordTitle')} · {fileName}
      </strong>
      <span>{t('pdf.passwordPrompt', { name: fileName })}</span>
      {incorrect && (
        <span role="alert" class="pdf-password-error">
          {t('pdf.passwordIncorrect')}
        </span>
      )}
      <input
        ref={input}
        type="password"
        autocomplete="off"
        aria-label={t('pdf.passwordLabel')}
        data-testid="pdf-password-input"
        value={password}
        onInput={(event) => setPassword(event.currentTarget.value)}
      />
      <footer>
        <button type="button" class="nav-btn" onClick={() => finish()}>
          {t('common.cancel')}
        </button>
        <button type="submit" class="nav-btn active" data-testid="pdf-password-open">
          {t('common.open')}
        </button>
      </footer>
    </form>
  );
}

export function promptPdfPassword(data: PdfPasswordRequest, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'pdf-password-dialog';
    dialog.setAttribute('aria-labelledby', 'pdf-password-title');
    const cancel = () => finish();
    function finish(password?: string) {
      window.removeEventListener('hashchange', cancel);
      signal?.removeEventListener('abort', cancel);
      dialog.close();
      render(null, dialog);
      dialog.remove();
      if (password !== undefined) resolve(password);
      else reject(new DOMException('Cancelled', 'AbortError'));
    }
    if (signal?.aborted) return cancel();
    dialog.oncancel = cancel;
    window.addEventListener('hashchange', cancel);
    signal?.addEventListener('abort', cancel);
    document.body.append(dialog);
    render(<PdfPasswordDialog {...data} finish={finish} />, dialog);
    dialog.showModal();
  });
}
