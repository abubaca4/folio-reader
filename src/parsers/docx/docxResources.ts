import type { FileEntry } from '@zip.js/zip.js';
import type { ParseJob } from '../core/abstractBookParser';
import { streamZipEntry } from '../archive/zipReader';
import { MAX_METAFILE_BYTES } from '../metafile/metafileLimits';
import { renderMetafile } from '../metafile/renderMetafile';
import { readDocxNumbering } from './docxNumbering';
import {
  type DocxPackage,
  readDocxRelationships,
  relatedDocxPart,
  resolveDocxPart,
} from './docxPackage';
import { readDocxStyles } from './docxStyles';
import type { DocumentResources } from './documentParagraphs';
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  wmf: 'image/wmf',
  emf: 'image/emf',
};

function imageMimeType(path: string): string | undefined {
  return IMAGE_MIME_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
}

function isMetafile(mimeType: string): boolean {
  return mimeType === 'image/wmf' || mimeType === 'image/emf';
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
async function readImage(entry: FileEntry, mimeType: string, signal?: AbortSignal): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  await streamZipEntry(entry, {
    maxBytes: isMetafile(mimeType) ? MAX_METAFILE_BYTES : MAX_IMAGE_BYTES,
    tooLarge: `DOCX image part is too large: ${entry.filename}`,
    signal,
    write(bytes) {
      parts.push(new Uint8Array(bytes));
    },
  });
  return new Blob(parts, { type: mimeType });
}

export async function storeDocumentImage(
  job: ParseJob,
  entries: DocxPackage['entries'],
  assetId: string
): Promise<boolean> {
  const mimeType = imageMimeType(assetId)!;
  const entry = entries.get(assetId)!;
  const read = () => readImage(entry, mimeType, job.signal);
  const blob = isMetafile(mimeType)
    ? await renderMetafile(job, {
        type: mimeType,
        size: entry.uncompressedSize,
        read,
      })
    : await read();
  job.throwIfAborted();
  if (!blob) return false;
  await job.writer.asset({ assetId, mimeType: blob.type, blob });
  return true;
}

export async function readDocumentResources(
  { entries, documentPath, relationshipsPath }: DocxPackage,
  signal?: AbortSignal
): Promise<DocumentResources> {
  const relationships = await readDocxRelationships(entries.get(relationshipsPath), signal);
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
  const styles = await readDocxStyles(entries.get(stylesPath), signal);
  const numbering = await readDocxNumbering(entries.get(numberingPath), signal);
  const urls = new Map<string, string>();
  const imagePaths = new Map<string, string>();
  for (const [id, relationship] of relationships) {
    if (relationship.external && relationship.type === 'hyperlink') {
      const url = approvedExternalUrl(relationship.target);
      if (url) urls.set(id, url);
    } else if (!relationship.external && relationship.type === 'image') {
      const path = resolveDocxPart(documentPath, relationship.target);
      const entry = path && entries.get(path);
      const mimeType = path && imageMimeType(path);
      if (
        path &&
        entry &&
        mimeType &&
        entry.uncompressedSize <= (isMetafile(mimeType) ? MAX_METAFILE_BYTES : MAX_IMAGE_BYTES)
      )
        imagePaths.set(id, path);
    }
  }
  return { styles, numbering, urls, imagePaths };
}
