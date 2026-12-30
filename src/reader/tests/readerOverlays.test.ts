import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookPropertiesModal } from '@/components/reader/dialogs/BookPropertiesModal';
import { FootnoteOverlay } from '@/components/reader/dialogs/FootnoteOverlay';
import { clearPdfPasswords, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { putAssetsBatch } from '@/storage';
import { makeMeta, resetReaderTestState } from './readerFixtures';

describe('reader overlays', () => {
  beforeEach(resetReaderTestState);

  it('tracks multi-page footnote scroll progress and traps arrow/escape keys inside FootnoteOverlay', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onClose = vi.fn();
    const outerKey = vi.fn();
    window.addEventListener('keydown', outerKey);

    try {
      render(
        h(FootnoteOverlay, {
          footnote: {
            id: 'n1',
            record: { pathHash: 'b1', noteId: 'n1', title: 'Note 1', html: '<p>Long note...</p>' },
          },
          onClose,
        }),
        host
      );

      // Escape must work in the first frame, before passive effects run.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
      onClose.mockClear();
      const body = host.querySelector('[data-testid="footnote-modal-body"]') as HTMLElement;
      Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true });
      Object.defineProperty(body, 'scrollHeight', { value: 600, configurable: true });

      body.scrollTop = 0;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe(
        '1/3 (0%)'
      );

      // ArrowDown scrolls the footnote body and does NOT leak to window keydown listeners.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(body.scrollTop).toBe(48);
      expect(outerKey).not.toHaveBeenCalled();

      body.scrollTop = 200;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe(
        '2/3 (50%)'
      );

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', outerKey);
      render(null, host);
      host.remove();
    }
  });

  it('loads cached footnote images, measures them and releases their URLs on close', async () => {
    const pathHash = 'illustrated-book';
    const assetId = 'note-image';
    const mimeType = 'image/png';
    await putAssetsBatch([{ pathHash, assetId, mimeType, blob: new Blob([], { type: mimeType }) }]);
    const objectUrl = 'blob:note-image';
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue(objectUrl);
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(
        h(FootnoteOverlay, {
          footnote: {
            id: 'n1',
            record: { pathHash, noteId: 'n1', html: `<img data-asset="${assetId}" alt="Figure">` },
          },
          onClose: vi.fn(),
        }),
        host
      );
      const body = host.querySelector<HTMLElement>('[data-testid="footnote-modal-body"]')!;
      const counter = host.querySelector('[data-testid="footnote-scroll-counter"]')!;
      const image = body.querySelector('img')!;
      Object.defineProperty(body, 'clientHeight', { value: 200 });
      let scrollHeight = 200;
      Object.defineProperty(body, 'scrollHeight', { get: () => scrollHeight });
      await vi.waitFor(() => expect(image.getAttribute('src')).toBe(objectUrl));
      expect(counter.textContent).toBe('1/1');
      scrollHeight = 600;
      image.dispatchEvent(new Event('load'));
      await vi.waitFor(() => expect(counter.textContent).toBe('1/3 (0%)'));
      render(null, host);
      await vi.waitFor(() => expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(objectUrl));
      expect(image.hasAttribute('src')).toBe(false);
    } finally {
      render(null, host);
      host.remove();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
    }
  });

  it('shows the saved WebDAV address and archive member instead of the cache key', () => {
    const book = makeMeta({
      sourceId: 'webdav:default',
      sourceUri: 'reader~nas.example@webdav:/Series/Book.fb2.zip',
      relativePath: 'cloud/webdav:default/Series/Book.fb2.zip::Book.fb2',
      archiveInnerPath: 'Book.fb2',
    });
    const host = document.createElement('div');
    try {
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      expect(host.querySelector('[data-testid="properties-file-path"]')?.textContent).toBe(
        'WebDAV · reader@nas.example · /Series/Book.fb2.zip::Book.fb2'
      );
    } finally {
      render(null, host);
    }
  });

  it.each([
    {
      metadata: { relativePath: 'local/Book.zip::legacy/path.fb2' },
      expectedPath: 'local/Book.zip::Книги/Роман.fb2',
    },
    {
      metadata: {
        sourceId: 'webdav:default',
        sourceUri: 'reader~nas.example@webdav:/Series/Book.zip',
        relativePath: 'cloud/webdav:default/Series/Book.zip::legacy/path.fb2',
      },
      expectedPath: 'WebDAV · reader@nas.example · /Series/Book.zip::Книги/Роман.fb2',
    },
  ])('shows the corrected ZIP path from $metadata.relativePath', ({ metadata, expectedPath }) => {
    const book = makeMeta({
      ...metadata,
      archiveInnerPath: 'legacy/path.fb2',
      archiveDisplayPath: 'Книги/Роман.fb2',
    });
    const host = document.createElement('div');
    try {
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      expect(host.querySelector('[data-testid="properties-file-path"]')?.textContent).toBe(
        expectedPath
      );
    } finally {
      render(null, host);
    }
  });

  it('shows the saved PDF password in book properties and forgets it on request', async () => {
    clearPdfPasswords();
    const book = makeMeta({ format: 'pdf', pathHash: 'locked-pdf', fileName: 'locked.pdf' });
    const host = document.createElement('div');
    try {
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      expect(host.querySelector('[data-testid="properties-pdf-password"]')).toBeNull();

      rememberPdfPassword(book.pathHash, 'open-sesame');
      render(null, host);
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      const input = host.querySelector<HTMLInputElement>('[data-testid="properties-pdf-password"]');
      expect(input).not.toBeNull();
      expect(input!.value).toBe('open-sesame');

      host
        .querySelector<HTMLButtonElement>('[data-testid="properties-pdf-password-forget"]')!
        .click();
      await new Promise((r) => setTimeout(r, 15));
      expect(recallPdfPassword(book.pathHash)).toBeUndefined();
      expect(host.querySelector('[data-testid="properties-pdf-password"]')).toBeNull();
    } finally {
      render(null, host);
      clearPdfPasswords();
    }
  });

  it('opens and closes fullscreen cover lightbox in BookPropertiesModal', async () => {
    const meta = makeMeta({ pathHash: 'cover-book', coverAssetId: 'cover.png' });
    await putAssetsBatch([
      {
        pathHash: meta.pathHash,
        assetId: 'cover.png',
        mimeType: 'image/png',
        blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      },
    ]);

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-cover';
    URL.revokeObjectURL = () => {};

    const host = document.createElement('div');
    document.body.appendChild(host);
    const onClose = vi.fn();

    try {
      render(h(BookPropertiesModal, { book: meta, onTogglePin: () => {}, onClose }), host);
      await new Promise((r) => setTimeout(r, 30));

      const coverBtn = host.querySelector(
        '[data-testid="properties-cover-btn"]'
      ) as HTMLButtonElement;
      expect(coverBtn).not.toBeNull();
      coverBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).not.toBeNull();

      // First Escape closes lightbox without closing Book Properties modal.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Second Escape closes Book Properties modal.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      render(null, host);
      host.remove();
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });
});
