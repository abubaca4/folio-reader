import type { FileEntry } from '@zip.js/zip.js';
import type { ParseJob } from '../core/abstractBookParser';
import { streamZipEntry } from '../packages/zipReader';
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
async function readImage(entry: FileEntry, mimeType: string, signal?: AbortSignal): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  await streamZipEntry(entry, {
    maxBytes: MAX_IMAGE_BYTES,
    tooLarge: `DOCX image part is too large: ${entry.filename}`,
    signal,
    write(bytes) {
      parts.push(new Uint8Array(bytes));
    },
  });
  return new Blob(parts, { type: mimeType });
}

export async function storeDocumentImages(
  job: ParseJob,
  entries: DocxPackage['entries'],
  referencedAssets: ReadonlySet<string>
) {
  for (const assetId of referencedAssets) {
    const mimeType = imageMimeType(assetId)!;
    const blob = await readImage(entries.get(assetId)!, mimeType, job.signal);
    job.throwIfAborted();
    await job.writer.asset({ assetId, mimeType, blob });
  }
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
      if (path && entry && entry.uncompressedSize <= MAX_IMAGE_BYTES && imageMimeType(path))
        imagePaths.set(id, path);
    }
  }
  return { styles, numbering, urls, imagePaths };
}
