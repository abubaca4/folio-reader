import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  recallDocumentLayout,
  supportsDocumentLayout,
  type DocumentLayout,
} from '@/reader/session/documentLayout';
import { loadDeviceSettings } from '@/storage';
import type { BookMetadata } from '@/types/book';
import { editDocumentLayout } from './chooseDocumentLayout';

export function DocumentLayoutProperty({
  book,
  onChange,
}: {
  book: BookMetadata;
  onChange?: (layout: DocumentLayout) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [book.pathHash]);

  if (!supportsDocumentLayout(book.format) || !loadDeviceSettings().askDocumentLayout) return null;
  const layout = recallDocumentLayout(book) ?? 'book';

  async function changeLayout() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setEditing(true);
    setFailed(false);
    try {
      const selected = await editDocumentLayout(book, layout, controller.signal);
      if (selected) onChange?.(selected);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      pending.current = null;
      setEditing(false);
    }
  }

  return (
    <>
      <dt>{t('documentLayout.title')}</dt>
      <dd>
        <button
          type="button"
          class="nav-btn"
          data-testid="properties-document-layout"
          disabled={editing}
          onClick={changeLayout}
        >
          {t(`documentLayout.${layout}`)}
        </button>
        {failed && <p role="alert">{t('documentLayout.failed')}</p>}
      </dd>
    </>
  );
}
