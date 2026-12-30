import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import type { ParseJob } from '../core/abstractBookParser';
import { externalImageMarkup, normalizeExternalImageUrl } from '../core/externalImages';
import { streamZipEntry } from '../archive/zipReader';
import { MAX_METAFILE_BYTES } from '../metafile/metafileLimits';
import { renderMetafile } from '../metafile/renderMetafile';
import { readDocxNumbering, type DocxNumbering } from './docxNumbering';
import {
  type DocxPackage,
  readDocxRelationships,
  relatedDocxPart,
  resolveDocxPart,
} from './docxPackage';
import { readDocxStyles, type DocxStyles } from './docxStyles';
import { isDrawingName, relationshipAttribute } from './docxXml';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const STRICT_DRAWING_NS = 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing';
const VML_NS = 'urn:schemas-microsoft-com:vml';
const VML_OFFICE_NS = 'urn:schemas-microsoft-com:office:office';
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

function documentImagePath(entries: DocxPackage['entries'], source: string, target: string) {
  const path = resolveDocxPart(source, target);
  if (!path) return;
  const entry = entries.get(path);
  const mimeType = imageMimeType(path);
  if (
    entry &&
    mimeType &&
    entry.uncompressedSize <= (isMetafile(mimeType) ? MAX_METAFILE_BYTES : MAX_IMAGE_BYTES)
  )
    return path;
}

export interface DocumentResources {
  styles: DocxStyles;
  numbering: DocxNumbering;
  imagePaths: Map<string, string>;
  imageUrls: Map<string, string>;
  urls: Map<string, string>;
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
  const imageUrls = new Map<string, string>();
  for (const [id, relationship] of relationships) {
    if (relationship.external && relationship.type === 'hyperlink') {
      const url = approvedExternalUrl(relationship.target);
      if (url) urls.set(id, url);
    } else if (relationship.type === 'image' && relationship.external) {
      const url = normalizeExternalImageUrl(relationship.target);
      if (url) imageUrls.set(id, url);
    } else if (relationship.type === 'image') {
      const path = documentImagePath(entries, documentPath, relationship.target);
      if (path) imagePaths.set(id, path);
    }
  }
  return { styles, numbering, urls, imagePaths, imageUrls };
}

function vmlOfficeAttribute(tag: SaxesTagNS, name: string) {
  return Object.values(tag.attributes).find(
    ({ local, uri }) => local === name && uri === VML_OFFICE_NS
  )?.value;
}

export class DocxImageMarkup {
  readonly referencedAssets = new Set<string>();
  private alt = '';

  constructor(private readonly resources: Pick<DocumentResources, 'imagePaths' | 'imageUrls'>) {}

  open(name: string, tag: SaxesTagNS) {
    if (name === 'drawing' || name === 'pict') this.alt = '';
    else if (tag.local === 'docPr' && (tag.uri === DRAWING_NS || tag.uri === STRICT_DRAWING_NS))
      this.alt = tag.attributes.descr?.value || tag.attributes.title?.value || '';
    else if (tag.local === 'blip' && isDrawingName(tag.uri))
      return this.image(
        relationshipAttribute(tag, 'embed'),
        relationshipAttribute(tag, 'link'),
        this.alt
      );
    else if (tag.uri === VML_NS) return this.vmlImage(tag);
  }

  private vmlImage(tag: SaxesTagNS) {
    if (tag.local === 'shape') this.alt = tag.attributes.alt?.value ?? '';
    else if (tag.local === 'imagedata') {
      const id = relationshipAttribute(tag, 'id') ?? vmlOfficeAttribute(tag, 'relid');
      return this.image(
        id,
        id,
        vmlOfficeAttribute(tag, 'title') || this.alt,
        tag.attributes.src?.value
      );
    }
  }

  private image(id: string | undefined, link: string | undefined, alt: string, source?: string) {
    const asset = id && this.resources.imagePaths.get(id);
    if (asset) {
      this.referencedAssets.add(asset);
      return {
        html: `<img data-asset="${escapeAttr(asset)}" alt="${escapeAttr(alt)}" class="folio-book-image" />`,
        text: '',
      };
    }
    if (link || source) {
      const url = (link && this.resources.imageUrls.get(link)) || source;
      const markup = externalImageMarkup(url, alt);
      if (markup || alt) return { html: markup ?? escapeHtml(alt), text: alt };
    }
  }
}
