import type { PDFDocumentProxy } from 'pdfjs-dist';
import { withPdfAbort } from './pdfAbort';
import { pdfPasswordErrorCode } from './pdfPasswordError';
import { openPdf } from './pdfSource';

interface PdfSessionOptions {
  password?: string;
  requestPassword?: (code: 1 | 2) => Promise<string | null>;
  signal?: AbortSignal;
}

export interface PdfSession {
  document: PDFDocumentProxy;
  numPages: number;
  password?: string;
  destroy(): Promise<void>;
}

async function openAttempt(
  blob: Blob,
  password?: string,
  signal?: AbortSignal
): Promise<PdfSession> {
  signal?.throwIfAborted();
  const task = await openPdf(blob, password, signal);
  try {
    // Observe the loading task even if cancellation occurred during startup.
    void task.promise.catch(() => {});
    const document = await withPdfAbort(signal, () => task.promise);
    if (!Number.isSafeInteger(document.numPages) || document.numPages < 1)
      throw new Error('Invalid PDF page count');
    return { document, numPages: document.numPages, password, destroy: task.destroy };
  } catch (error) {
    await task.destroy().catch(() => {});
    throw error;
  }
}

export async function openPdfSession(
  blob: Blob,
  { password, requestPassword, signal }: PdfSessionOptions
): Promise<PdfSession> {
  while (true) {
    try {
      return await openAttempt(blob, password, signal);
    } catch (error) {
      const code = pdfPasswordErrorCode(error);
      if (!code || !requestPassword) throw error;
      const entered = await withPdfAbort(signal, () => requestPassword(code));
      if (entered === null) throw new DOMException('PDF password cancelled', 'AbortError');
      password = entered;
    }
  }
}
