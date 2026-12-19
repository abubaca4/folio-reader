import { h, render } from 'preact';
import { expect, it, vi } from 'vitest';
import type { BookMetadata } from '@/types/book';
import { openPdf } from '@/parsers/fixedPage/pdfSource';
import { forgetPdfPassword, recallPdfPassword } from '@/parsers/pdfPassword';
import { PdfView } from './PdfView';

vi.mock('@/platform', () => ({
  getPlatform: () => ({ fileStore: { getFile: async () => new Blob(['pdf']) } }),
}));
vi.mock('@/parsers/fixedPage/pdfSource', () => ({
  openPdf: vi.fn(async (_blob: Blob, password?: string) => ({
    promise:
      password === 'valid'
        ? Promise.resolve({ numPages: 1 })
        : Promise.reject({ name: 'PasswordException', code: password ? 2 : 1 }),
    destroy: async () => {},
  })),
}));

it('retries identical PDF submissions and only remembers a validated password', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  const host = document.createElement('div');
  const book = {
    opfsKey: 'payload',
    pathHash: 'locked',
    format: 'pdf',
    fileName: 'locked.pdf',
    chapterCount: 1,
  } as BookMetadata;
  try {
    render(h(PdfView, { book, index: 0, onPage: vi.fn(), onLocationChange: vi.fn() }), host);
    for (const password of ['wrong', 'wrong', 'valid']) {
      await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
      expect(recallPdfPassword(book.pathHash)).toBeUndefined();
      document.querySelector<HTMLInputElement>('[data-testid=pdf-password-input]')!.value =
        password;
      document.querySelector<HTMLButtonElement>('[data-testid=pdf-password-open]')!.click();
    }
    await vi.waitFor(() => expect(recallPdfPassword(book.pathHash)).toBe('valid'));
    expect(openPdf).toHaveBeenCalledTimes(4);
  } finally {
    render(null, host);
    forgetPdfPassword(book.pathHash);
    vi.unstubAllGlobals();
  }
});
