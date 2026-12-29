import 'fake-indexeddb/auto';
import { render } from 'preact';
import { expect, it, vi } from 'vitest';
import { BookPropertiesModal } from '@/components/reader/dialogs/BookPropertiesModal';
import { clearFolioDBDataForTests, putAssetsBatch } from '@/storage';
import type { BookMetadata } from '@/types/book';
import { BookCoverThumb } from './BookCoverThumb';

it('uses format placeholders when the library and properties cannot display a cover', async () => {
  await clearFolioDBDataForTests();
  const book: BookMetadata = {
    pathHash: 'broken-cover',
    fileName: 'Broken cover.fb2',
    relativePath: 'local/Broken cover.fb2',
    coverAssetId: 'cover.png',
    format: 'fb2',
    title: 'Broken cover',
    authors: [],
    genres: [],
    chapterCount: 1,
    totalChars: 30,
    fileSize: 512,
    isPinned: false,
    lastOpenedAt: 1,
    addedAt: 1,
    toc: [],
  };
  await putAssetsBatch([
    {
      pathHash: book.pathHash,
      assetId: book.coverAssetId!,
      mimeType: 'image/png',
      blob: new Blob([], { type: 'image/png' }),
    },
  ]);
  const createUrl = URL.createObjectURL;
  const revokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:broken-cover';
  URL.revokeObjectURL = vi.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    render(
      <>
        <BookCoverThumb book={book} format={book.format} />
        <BookPropertiesModal book={book} onTogglePin={vi.fn()} onClose={vi.fn()} />
      </>,
      host
    );
    for (const selector of ['.book-cover-img', '.properties-cover-btn img']) {
      const img = await vi.waitFor(() => {
        const cover = host.querySelector(selector);
        expect(cover).not.toBeNull();
        return cover!;
      });
      img.dispatchEvent(new Event('error'));
    }
    await vi.waitFor(() => {
      const labels = [...host.querySelectorAll('.book-cover-placeholder')];
      expect(labels.map((label) => label.textContent)).toEqual(['FB2', 'FB2']);
      expect(host.querySelector('.properties-cover-btn')).toBeNull();
    });
  } finally {
    render(null, host);
    host.remove();
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = revokeUrl;
  }
});
