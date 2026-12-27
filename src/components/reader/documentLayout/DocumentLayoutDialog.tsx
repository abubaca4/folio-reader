import { render } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '@/i18n';
import type { DocumentLayout } from '@/reader/session/documentLayout';
import '@/components/TextEncodingDialog.css';
import './DocumentLayoutDialog.css';

interface LayoutPickerProps {
  name: string;
  initial: DocumentLayout;
  editing: boolean;
  finish: (layout?: DocumentLayout) => void;
}

function LayoutPicker({ name, initial, editing, finish }: LayoutPickerProps) {
  const [layout, setLayout] = useState(initial);
  return (
    <form
      class="document-layout-form"
      onSubmit={(event) => {
        event.preventDefault();
        finish(layout);
      }}
    >
      <strong id="document-layout-title">
        {t('documentLayout.title')} · {name}
      </strong>
      <label>
        <input
          type="radio"
          name="document-layout"
          value="book"
          checked={layout === 'book'}
          onChange={() => setLayout('book')}
        />
        {t('documentLayout.book')}
      </label>
      <label>
        <input
          type="radio"
          name="document-layout"
          value="sheet"
          checked={layout === 'sheet'}
          onChange={() => setLayout('sheet')}
          aria-describedby="document-layout-note"
        />
        {t('documentLayout.sheet')}
      </label>
      <p class="muted" id="document-layout-note">
        {t('documentLayout.note')}
      </p>
      <footer>
        <button type="button" class="nav-btn" onClick={() => finish()}>
          {t('common.cancel')}
        </button>
        <button type="submit" class="nav-btn active" data-testid="document-layout-submit">
          {t(editing ? 'library.save' : 'common.open')}
        </button>
      </footer>
    </form>
  );
}

export function promptDocumentLayout(
  options: Omit<LayoutPickerProps, 'finish'>,
  signal: AbortSignal
): Promise<DocumentLayout | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'encoding-dialog';
    dialog.dataset.testid = 'document-layout-dialog';
    dialog.setAttribute('aria-labelledby', 'document-layout-title');
    const cancel = () => finish();
    function finish(layout?: DocumentLayout) {
      window.removeEventListener('hashchange', cancel);
      signal.removeEventListener('abort', cancel);
      dialog.close();
      render(null, dialog);
      dialog.remove();
      resolve(layout);
    }
    dialog.oncancel = (event) => {
      event.preventDefault();
      cancel();
    };
    window.addEventListener('hashchange', cancel);
    signal.addEventListener('abort', cancel);
    document.body.append(dialog);
    render(<LayoutPicker {...options} finish={finish} />, dialog);
    dialog.showModal();
  });
}
