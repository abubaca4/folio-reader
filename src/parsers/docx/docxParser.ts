import type { ChapterRecord } from '@/types/book';
import { escapeHtml } from '@/utils/xmlSanitize';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { DocxDocument } from './document';
import type { DocumentResources } from './documentParagraphs';
import { type DocxPackage, readDocxCoreMetadata, withDocxPackage } from './docxPackage';
import { readDocumentResources, storeDocumentImages } from './docxResources';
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

  async function writeChapters() {
    for (const chapter of chapters.splice(0)) {
      job.throwIfAborted();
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

  for (const index of document.chapters.deferredChapters) {
    const chapter = await job.writer.readChapter(index);
    job.throwIfAborted();
    if (!chapter) continue;
    chapters.push({ ...chapter, html: document.resolveChapterMarkup(chapter.html) });
    if (chapters.length === LINK_BATCH_SIZE) await writeChapters();
  }
  await writeChapters();

  await storeDocumentImages(job, parts.entries, document.referencedAssets);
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
