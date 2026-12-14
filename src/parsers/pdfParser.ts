import type { PDFDocumentProxy } from 'pdfjs-dist';
import pdfModuleUrl from 'pdfjs-dist/legacy/build/pdf.min.mjs?url';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { putBookMetadata } from '@/storage/db';
import type { BookMetadata, TocItem } from '@/types/book';
import { PARSER_VERSION, type BookFormatParser, type ParseContext } from './registry';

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
    wasmUrl: url('wasm/'),
    iccUrl: url('iccs/'),
  };
}

// Use the same local, prebuilt modules in dev and the offline PWA. PDF.js
// owns its worker. Only the requested ranges of the source enter JS memory.
export async function openPdf(blob: Blob) {
  const pdf = await loadPdfModule();
  pdf.GlobalWorkerOptions.workerSrc = workerUrl;
  const chunk = 128 * 1024;
  const initial = new Uint8Array(await blob.slice(0, chunk).arrayBuffer());
  const range = new pdf.PDFDataRangeTransport(blob.size, initial, true);
  let closed = false;
  range.abort = () => { closed = true; };
  range.requestDataRange = (start, end) => {
    void blob.slice(start, end).arrayBuffer().then(buffer => {
      if (!closed) range.onDataRange(start, new Uint8Array(buffer));
    }, () => { void task.destroy(); });
  };
  const task = pdf.getDocument({
    range, rangeChunkSize: chunk, disableStream: true, disableAutoFetch: true,
    useWasm: true, useSystemFonts: true, canvasMaxAreaInBytes: 32 * 1024 * 1024,
    ...pdfAssetUrls(typeof window === 'undefined' ? 'http://localhost/' : window.location.href),
  });
  return task;
}

export async function pdfOutline(document: PDFDocumentProxy): Promise<TocItem[]> {
  const outline = await document.getOutline();
  let id = 0;
  async function walk(nodes: NonNullable<typeof outline>): Promise<TocItem[]> {
    const result: TocItem[] = [];
    for (const node of nodes) {
      const children = await walk(node.items);
      let index: number | undefined;
      try {
        const dest = typeof node.dest === 'string' ? await document.getDestination(node.dest) : node.dest;
        const ref = dest?.[0];
        if (typeof ref === 'number') index = ref;
        else if (ref) index = await document.getPageIndex(ref);
      } catch { /* Keep navigable descendants of an invalid destination. */ }
      if (index === undefined || !Number.isInteger(index) || index < 0 || index >= document.numPages) {
        index = children[0]?.chapterIndex;
      }
      if (index === undefined || !node.title.trim()) result.push(...children);
      else result.push({ id: 'pdf-toc-' + id++, title: node.title.trim(), chapterIndex: index, children });
    }
    return result;
  }
  return walk(outline ?? []);
}

export class PdfParser implements BookFormatParser {
  readonly format = 'pdf' as const;
  readonly extensions = ['.pdf'] as const;
  canParse(name: string) { return /\.pdf$/i.test(name); }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const task = await openPdf(ctx.blob);
    try {
      const doc = await task.promise;
      ctx.onProgress?.({ stage: 'parsing', percent: 60 });
      const toc = await pdfOutline(doc).catch(() => []);
      const metadata = await doc.getMetadata().catch(() => null);
      const info = metadata?.info as { Title?: string; Author?: string } | undefined;
      const now = Date.now();
      const book: BookMetadata = {
        pathHash: ctx.pathHash, relativePath: ctx.relativePath, fileName: ctx.fileName,
        fileSize: ctx.fileSize, opfsKey: ctx.opfsKey, format: 'pdf', parserVersion: PARSER_VERSION,
        title: info?.Title?.trim() || ctx.fileName.replace(/\.pdf$/i, ''),
        authors: info?.Author?.trim() ? [info.Author.trim()] : [], genres: [],
        chapterCount: doc.numPages, totalChars: 0, toc,
        isPinned: false, addedAt: now, lastOpenedAt: now,
      };
      await putBookMetadata(book);
      ctx.onProgress?.({ stage: 'saving', percent: 100 });
      return book;
    } finally {
      await task.destroy();
    }
  }
}
