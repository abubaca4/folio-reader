import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { TocItem } from '@/types/book';
import type { ParseJob } from '../core/abstractBookParser';
import { openPdfSession, type PdfSession } from './pdfSession';
import { recallPdfPassword, rememberPdfPassword } from '../pdfPassword';
import { AbstractFixedPageParser } from './abstractFixedPageParser';
import { withPdfAbort } from './pdfAbort';

type PdfOutlineNode = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>[number];

async function destinationIndex(document: PDFDocumentProxy, destination: PdfOutlineNode['dest']) {
  try {
    const resolved =
      typeof destination === 'string' ? await document.getDestination(destination) : destination;
    const ref = resolved?.[0];
    const index = typeof ref === 'number' ? ref : ref && (await document.getPageIndex(ref));
    if (
      typeof index === 'number' &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < document.numPages
    )
      return index;
  } catch {
    /* Keep navigable descendants of an invalid destination. */
  }
}

export async function pdfOutline(
  document: PDFDocumentProxy,
  signal?: AbortSignal
): Promise<TocItem[]> {
  const outline = await document.getOutline();
  let id = 0;
  let visited = 0;
  async function walk(nodes: PdfOutlineNode[], depth: number): Promise<TocItem[]> {
    const result: TocItem[] = [];
    if (depth > 64) return result;
    for (const node of nodes) {
      signal?.throwIfAborted();
      if (visited === 65_535) break;
      visited++;
      const children = await walk(node.items, depth + 1);
      signal?.throwIfAborted();
      const index = (await destinationIndex(document, node.dest)) ?? children[0]?.chapterIndex;
      const title = node.title.trim();
      if (index === undefined || !title) {
        for (const child of children) result.push(child);
      } else {
        result.push({ id: 'pdf-toc-' + id++, title, chapterIndex: index, children });
      }
    }
    return result;
  }
  return walk(outline ?? [], 0);
}

export class PdfParser extends AbstractFixedPageParser<PdfSession> {
  readonly format = 'pdf' as const;

  protected async open(job: ParseJob) {
    const { context, signal } = job;
    const { blob, fileName, pathHash, requestPdfPassword } = context;
    const session = await openPdfSession(blob, {
      password: context.pdfPassword ?? recallPdfPassword(pathHash),
      requestPassword: requestPdfPassword
        ? (code) => requestPdfPassword(code === 2, fileName, pathHash)
        : undefined,
      signal,
    });
    const { password } = session;
    if (password !== undefined) job.onSuccess(() => rememberPdfPassword(pathHash, password));
    return session;
  }

  protected async describe({ document }: PdfSession, job: ParseJob) {
    const toc = await withPdfAbort(job.signal, () =>
      pdfOutline(document, job.signal).catch(() => [])
    );
    const metadata = await withPdfAbort(job.signal, () => document.getMetadata().catch(() => null));
    const info = metadata?.info as { Title?: string; Author?: string } | undefined;
    const title = info?.Title?.trim();
    const author = info?.Author?.trim();
    return { toc, ...(title && { title }), authors: author ? [author] : [] };
  }
}
