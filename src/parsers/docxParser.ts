import { type FileEntry } from '@zip.js/zip.js';
import { getChapter, putAssetsBatch, putBookMetadata, putChaptersBatch } from '@/storage/db';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import { escapeHtml } from '@/utils/xmlSanitize';
import { DocxDocument } from './docxDocument';
import { readDocxNumbering } from './docxNumbering';
import {
  type DocxPackage,
  MAX_DOCUMENT_XML_BYTES,
  withDocxPackage,
  readDocxCoreMetadata,
  readDocxRelationships,
  readDocxXml,
  relatedDocxPart,
  resolveDocxPart,
} from './packages/docxPackage';
import { readDocxStyles } from './docxStyles';
import { parserVersion } from './core/parserVersion';
import type { BookFormatParser, ParseContext } from './core/contracts';

const CHAPTER_BATCH_SIZE = 8;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
};

function imageMimeType(path: string): string | undefined {
  return IMAGE_MIME_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
}

function approvedExternalUrl(target: string): string | undefined {
  try {
    const url = new URL(target);
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:'
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

async function readImage(entry: FileEntry, mimeType: string): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(bytes) {
        size += bytes.byteLength;
        if (size > MAX_IMAGE_BYTES)
          throw new Error(`DOCX image part is too large: ${entry.filename}`);
        parts.push(new Uint8Array(bytes));
      },
    })
  );
  return new Blob(parts, { type: mimeType });
}

async function readDocumentResources({ entries, documentPath, relationshipsPath }: DocxPackage) {
  const relationships = await readDocxRelationships(entries.get(relationshipsPath));
  const stylesPath = relatedDocxPart(
    relationships,
    'styles',
    documentPath,
    resolveDocxPart(documentPath, 'styles.xml')!
  );
  const numberingPath = relatedDocxPart(
    relationships,
    'numbering',
    documentPath,
    resolveDocxPart(documentPath, 'numbering.xml')!
  );
  const styles = await readDocxStyles(entries.get(stylesPath));
  const numbering = await readDocxNumbering(entries.get(numberingPath));
  const urls = new Map<string, string>();
  const imagePaths = new Map<string, string>();
  for (const [id, relationship] of relationships) {
    if (relationship.external && relationship.type === 'hyperlink') {
      const url = approvedExternalUrl(relationship.target);
      if (url) urls.set(id, url);
    } else if (!relationship.external && relationship.type === 'image') {
      const path = resolveDocxPart(documentPath, relationship.target);
      const entry = path && entries.get(path);
      if (path && entry && entry.uncompressedSize <= MAX_IMAGE_BYTES && imageMimeType(path))
        imagePaths.set(id, path);
    }
  }
  return { styles, numbering, urls, imagePaths };
}

export async function readDocxMetadata(blob: Blob) {
  return withDocxPackage(blob, ({ entries, corePath }) =>
    readDocxCoreMetadata(entries.get(corePath))
  );
}

export class DocxParser implements BookFormatParser {
  readonly format = 'docx' as const;
  readonly extensions = ['.docx'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.docx');
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const {
      pathHash,
      relativePath,
      fileName,
      fileSize,
      opfsKey,
      archiveInnerPath,
      zipCodepage,
      contentHash,
    } = ctx;
    return withDocxPackage(ctx.blob, async (parts) => {
      const { entries, documentEntry, corePath } = parts;
      const { styles, numbering, imagePaths, urls } = await readDocumentResources(parts);
      const core = await readDocxCoreMetadata(entries.get(corePath));
      const batch: ChapterRecord[] = [];
      const document = new DocxDocument(pathHash, styles, numbering, imagePaths, urls, (chapter) =>
        batch.push(chapter)
      );
      let lastPercent = -1;
      await readDocxXml(
        documentEntry,
        document.parser,
        MAX_DOCUMENT_XML_BYTES,
        async (bytesRead) => {
          if (batch.length >= CHAPTER_BATCH_SIZE) await putChaptersBatch(batch.splice(0));
          const percent = Math.min(
            90,
            Math.floor((bytesRead * 90) / Math.max(documentEntry.uncompressedSize, 1))
          );
          if (percent !== lastPercent) {
            lastPercent = percent;
            ctx.onProgress?.({ stage: 'parsing', percent });
          }
        }
      );
      const toc = document.finish();
      await putChaptersBatch(batch.splice(0));

      // Forward links can target a bookmark in a chapter that was still being parsed.
      for (const chapterIndex of document.linkedChapters) {
        const chapter = await getChapter(pathHash, chapterIndex);
        if (!chapter) continue;
        batch.push({ ...chapter, html: document.resolveLinks(chapter.html) });
        if (batch.length >= CHAPTER_BATCH_SIZE) await putChaptersBatch(batch.splice(0));
      }
      await putChaptersBatch(batch);
      for (const assetId of document.referencedAssets) {
        const mimeType = imageMimeType(assetId)!;
        const blob = await readImage(entries.get(assetId)!, mimeType);
        await putAssetsBatch([{ pathHash, assetId, mimeType, blob }]);
      }

      const now = Date.now();
      const metadata: BookMetadata = {
        pathHash,
        relativePath,
        fileName,
        fileSize,
        opfsKey,
        archiveInnerPath,
        zipCodepage,
        contentHash,
        format: this.format,
        title: core.title || fileName.replace(/\.docx$/i, '') || fileName,
        authors: core.creator ? [core.creator] : [],
        language: core.language,
        annotation: core.description ? escapeHtml(core.description) : undefined,
        year: core.year,
        genres: [],
        chapterCount: document.chapterIds.length,
        totalChars: document.totalChars,
        parserVersion: parserVersion('docx'),
        isPinned: false,
        lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
        cachedWithoutReading: ctx.cachedWithoutReading,
        addedAt: now,
        chapterIds: document.chapterIds,
        chapterWeights: document.chapterWeights,
        toc,
      };
      await putBookMetadata(metadata);
      ctx.onProgress?.({ stage: 'saving', percent: 100 });
      return metadata;
    });
  }
}
