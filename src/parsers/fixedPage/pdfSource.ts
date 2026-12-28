import type { PDFDocumentLoadingTask } from 'pdfjs-dist';
import pdfModuleUrl from 'pdfjs-dist/legacy/build/pdf.min.mjs?url';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

export function loadPdfModule(): Promise<typeof import('pdfjs-dist')> {
  return import(/* @vite-ignore */ pdfModuleUrl);
}

// PDF.js fetches built-in CMaps, standard-font data, WASM image decoders and
// the CMYK ICC profile from these bases (copied verbatim from pdfjs-dist by
// the `folio-pdfjs-assets` Vite plugin and precached with the shell). Without
// them, JPXDecode/JBIG2Decode/CCITTFaxDecode images and non-embedded CID or
// standard fonts render blank while the rest of the page still draws.
export function pdfAssetUrls(pageUrl: string) {
  const url = (path: string) => new URL(`./pdfjs/${path}`, pageUrl).href;
  return {
    cMapUrl: url('cmaps/'),
    standardFontDataUrl: url('standard_fonts/'),
    wasmUrl: new URL('./pdfjs/wasm/', pageUrl).href,
    iccUrl: url('iccs/'),
  };
}

// Use the same local, prebuilt modules in dev and the offline PWA. PDF.js
// owns its worker. Only the requested ranges of the source enter JS memory.
export async function openPdf(
  blob: Blob,
  password?: string,
  signal?: AbortSignal
): Promise<Pick<PDFDocumentLoadingTask, 'promise' | 'destroy'>> {
  const pdf = await loadPdfModule();
  pdf.GlobalWorkerOptions.workerSrc = workerUrl;
  const chunk = 128 * 1024;
  const initial = new Uint8Array(await blob.slice(0, chunk).arrayBuffer());
  signal?.throwIfAborted();
  const range = new pdf.PDFDataRangeTransport(blob.size, initial, true);
  let closed = false;
  let rejectRange!: (reason: unknown) => void;
  const rangeFailure = new Promise<never>((_, reject) => {
    rejectRange = reject;
  });
  range.abort = () => {
    closed = true;
  };
  range.requestDataRange = (start, end) => {
    if (closed) return;
    void blob
      .slice(start, end)
      .arrayBuffer()
      .then(
        (buffer) => {
          if (!closed) range.onDataRange(start, new Uint8Array(buffer));
        },
        (error) => {
          if (closed) return;
          rejectRange(error);
          void destroy().catch(() => {});
        }
      );
  };
  const task = pdf.getDocument({
    range,
    rangeChunkSize: chunk,
    disableStream: true,
    disableAutoFetch: true,
    useWasm: true,
    useSystemFonts: true,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    ...(password === undefined ? {} : { password }),
    ...pdfAssetUrls(typeof window === 'undefined' ? 'http://localhost/' : window.location.href),
  });
  let closing: Promise<void> | undefined;
  const destroy = () => {
    closed = true;
    return (closing ??= task.destroy());
  };
  return { promise: Promise.race([task.promise, rangeFailure]), destroy };
}
