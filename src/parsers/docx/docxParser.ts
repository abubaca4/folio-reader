import type { ChapterRecord } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { DocxDocument } from './document';
import type { DocumentResources } from './documentParagraphs';
import { type DocxPackage, readDocxCoreMetadata, withDocxPackage } from './docxPackage';
import { readDocumentResources, storeDocumentImage } from './docxResources';
import { readDocxXml } from './docxXml';

const MAX_DOCUMENT_XML_BYTES = 256 * 1024 * 1024;
const LINK_BATCH_SIZE = 8;

export function readDocxMetadata(blob: Blob) {
  return withDocxPackage(blob, ({ entries, corePath }) =>
    readDocxCoreMetadata(entries.get(corePath))
  );
}

async function readDocument(job: ParseJob, parts: DocxPackage, resources: DocumentResources) {
  const { documentEntry } = parts;
  const chapters: Omit<ChapterRecord, 'pathHash'>[] = [];
  const document = new DocxDocument(resources, (chapter) => chapters.push(chapter));
  const imageChapters = new Set<number>();
  const hasMetafiles = [...resources.imagePaths.values()].some((path) =>
    /\.(?:wmf|emf)$/i.test(path)
  );

  async function writeChapters() {
    for (const chapter of chapters.splice(0)) {
      job.throwIfAborted();
      if (hasMetafiles && chapter.html.includes('<img data-asset='))
        imageChapters.add(chapter.chapterIndex);
      const write = job.writer.chapter(chapter);
      if (write) await write;
    }
  }

  let lastPercent = -1;
  await readDocxXml(documentEntry, document.parser, {
    maxBytes: MAX_DOCUMENT_XML_BYTES,
    signal: job.signal,
    async onChunk(bytesRead) {
      // Saxes emits synchronously. Drain each feed before handing it more XML.
      if (chapters.length) await writeChapters();
      const percent = Math.min(
        90,
        Math.floor((bytesRead * 90) / Math.max(documentEntry.uncompressedSize, 1))
      );
      if (percent !== lastPercent) {
        lastPercent = percent;
        job.report('parsing', percent);
      }
    },
  });
  const toc = document.finish();
  await writeChapters();

  const failedAssets = new Set<string>();
  for (const assetId of document.referencedAssets) {
    if (!(await storeDocumentImage(job, parts.entries, assetId)))
      failedAssets.add(escapeAttr(assetId));
  }
  const deferred = new Set(document.chapters.deferredChapters);
  const pending = failedAssets.size ? new Set([...deferred, ...imageChapters]) : deferred;
  for (const index of pending) {
    const chapter = await job.writer.readChapter(index);
    job.throwIfAborted();
    if (!chapter) continue;
    let html = deferred.has(index) ? document.resolveChapterMarkup(chapter.html) : chapter.html;
    if (failedAssets.size && imageChapters.has(index)) {
      html = html.replace(
        /<img data-asset="([^"]*)" alt="[^"]*" class="folio-book-image" \/>/g,
        (markup, assetId: string) => (failedAssets.has(assetId) ? '' : markup)
      );
    }
    if (html !== chapter.html) chapters.push({ ...chapter, html });
    if (chapters.length === LINK_BATCH_SIZE) await writeChapters();
  }
  await writeChapters();

  const { chapterIds, chapterWeights, totalChars, docxSheetStarts } = document.chapters;
  return {
    toc,
    chapterCount: chapterIds.length,
    chapterIds,
    chapterWeights,
    totalChars,
    docxSheetStarts,
    ...(document.pageLayout.geometry && { docxPage: document.pageLayout.geometry }),
  };
}

export class DocxParser extends AbstractBookParser {
  readonly format = 'docx' as const;

  protected async parseBook(job: ParseJob) {
    return withDocxPackage(
      job.context.blob,
      async (parts) => {
        const resources = await readDocumentResources(parts, job.signal);
        const core = await readDocxCoreMetadata(parts.entries.get(parts.corePath), job.signal);
        const output = await readDocument(job, parts, resources);
        return {
          ...output,
          ...(core.title ? { title: core.title } : {}),
          authors: core.creator ? [core.creator] : [],
          language: core.language,
          annotation: core.description ? escapeHtml(core.description) : undefined,
          year: core.year,
        };
      },
      job.signal
    );
  }
}
