import { BlobReader, BlobWriter, type FileEntry, ZipReader } from '@zip.js/zip.js';
import type { ZipCodepage } from '@/types/book';
import { xmlAttribute } from '../xml/attributes';
import { createXmlDecoder, XML_PROLOG_BYTES } from '../xml/encoding';
import { createXmlParser } from '../xml/events';
import { extractZipEntryBlob, inspectZipArchive } from '../zipArchive';
import { epubRootfilePath, opfMetaAttributes } from './epubMetadata';
import { configureMetadataZip, readMetadataXml } from './metadataZip';

function base64ToBlob(base64: string, contentType: string): Blob | null {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned) return null;
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: contentType || 'image/jpeg' });
  } catch {
    return null;
  }
}

function resolveRelativePath(baseDir: string, relHref: string): string {
  const combined = baseDir ? `${baseDir}/${relHref}` : relHref;
  const parts: string[] = [];
  for (const seg of combined.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function guessImageMime(pathOrType?: string): string {
  const lower = (pathOrType ?? '').toLowerCase();
  if (lower.endsWith('.png') || lower.includes('png')) return 'image/png';
  if (lower.endsWith('.webp') || lower.includes('webp')) return 'image/webp';
  if (lower.endsWith('.gif') || lower.includes('gif')) return 'image/gif';
  if (lower.endsWith('.svg') || lower.includes('svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

async function extractCoverBlobFromFb2(blob: Blob): Promise<Blob | null> {
  const probe = new Uint8Array(await blob.slice(0, XML_PROLOG_BYTES).arrayBuffer());
  const decoder = createXmlDecoder(probe);

  let coverId = '';
  let inCoverpage = false;
  let capturingBinaryId: string | null = null;
  let capturingMime = 'image/jpeg';
  const binaryChunks: string[] = [];
  let matchedBlob: Blob | null = null;
  // Some books place their cover binary before the reference.
  const fallbackBinaries = new Map<string, { mime: string; data: string }>();

  function selectCover(href: string) {
    const id = href.trim().replace(/^#/, '');
    if (!id || coverId) return;
    coverId = id;
    const binary = fallbackBinaries.get(id);
    if (binary) matchedBlob = base64ToBlob(binary.data, binary.mime);
    fallbackBinaries.clear();
  }

  const parser = createXmlParser(
    {
      open(name, attrs) {
        if (matchedBlob) return;
        if (name === 'coverpage') {
          inCoverpage = true;
          return;
        }
        if (inCoverpage && name === 'image') {
          selectCover(xmlAttribute(attrs, 'l:href', 'xlink:href', 'href') ?? '');
          return;
        }
        if (name === 'binary') {
          const id = xmlAttribute(attrs, 'id')?.trim();
          if (!id) return;
          if (coverId ? id === coverId : fallbackBinaries.size < 2) {
            capturingBinaryId = id;
            capturingMime = xmlAttribute(attrs, 'content-type')?.trim() || 'image/jpeg';
            binaryChunks.length = 0;
          }
        }
      },
      text(txt) {
        if (capturingBinaryId) {
          binaryChunks.push(txt);
        }
      },
      close(name) {
        if (name === 'coverpage') {
          inCoverpage = false;
        } else if (name === 'binary' && capturingBinaryId) {
          const joined = binaryChunks.join('');
          binaryChunks.length = 0;
          if (coverId && capturingBinaryId === coverId) {
            matchedBlob = base64ToBlob(joined, capturingMime);
          } else if (!coverId && fallbackBinaries.size < 2) {
            fallbackBinaries.set(capturingBinaryId, { mime: capturingMime, data: joined });
          }
          capturingBinaryId = null;
        }
      },
    },
    true
  );

  const stream = blob.stream();
  const reader = stream.getReader();
  try {
    while (!matchedBlob) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parser.write(decoder.decode(value, { stream: true }));
      }
    }
    if (matchedBlob) {
      await reader.cancel();
    } else {
      const tail = decoder.decode();
      if (tail) parser.write(tail);
      parser.close();
    }
  } finally {
    reader.releaseLock();
  }

  return matchedBlob;
}

function selectEpubCover(xml: string, opfDir: string) {
  let coverId = '';
  let cover: { href: string; mediaType: string } | undefined;
  const manifest = new Map<string, NonNullable<typeof cover>>();

  createXmlParser({
    open(name, attrs) {
      if (name === 'meta') {
        const meta = opfMetaAttributes(attrs);
        if (meta.name === 'cover' && meta.content) coverId = meta.content;
      }
      if (name !== 'item') return;
      const href = xmlAttribute(attrs, 'href');
      if (!href) return;
      const item = {
        href: resolveRelativePath(opfDir, href),
        mediaType: xmlAttribute(attrs, 'media-type') ?? '',
      };
      const id = xmlAttribute(attrs, 'id');
      if (id) manifest.set(id, item);
      const properties = xmlAttribute(attrs, 'properties');
      if (properties?.split(/\s+/).includes('cover-image')) cover ??= item;
    },
  })
    .write(xml)
    .close();
  return cover ?? manifest.get(coverId);
}

async function extractCoverBlobFromEpub(blob: Blob): Promise<Blob | null> {
  configureMetadataZip();
  const reader = new ZipReader(new BlobReader(blob));
  try {
    const entries = await reader.getEntries();
    const byLower = new Map<string, FileEntry>();
    for (const entry of entries) {
      if (!entry.directory) {
        byLower.set(entry.filename.toLowerCase(), entry);
      }
    }
    const findEntry = (p: string): FileEntry | undefined => {
      const clean = p.replace(/^\/+/, '');
      let decoded = clean;
      try {
        decoded = decodeURIComponent(clean);
      } catch {
        // Ignore malformed URI sequences
      }
      return (
        entries.find(
          (e): e is FileEntry => !e.directory && (e.filename === clean || e.filename === decoded)
        ) ??
        byLower.get(clean.toLowerCase()) ??
        byLower.get(decoded.toLowerCase())
      );
    };

    const containerEntry = findEntry('META-INF/container.xml');
    if (!containerEntry) return null;
    const containerXml = await readMetadataXml(containerEntry);

    const opfPath = epubRootfilePath(containerXml);
    if (!opfPath) return null;

    const opfEntry = findEntry(opfPath);
    if (!opfEntry) return null;
    const opfXml = await readMetadataXml(opfEntry);
    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

    const cover = selectEpubCover(opfXml, opfDir);
    if (!cover?.href) return null;
    const coverEntry = findEntry(cover.href);
    if (!coverEntry) return null;
    const mime = cover.mediaType || guessImageMime(cover.href);
    return await coverEntry.getData(new BlobWriter(mime));
  } finally {
    await reader.close();
  }
}

/**
 * Extracts only the raw cover image Blob directly from a local/uploaded `File` (`.fb2`,
 * `.fb2.zip`, `.zip`, `.epub`) without keeping full chapter payloads in IndexedDB or OPFS.
 */
export async function extractCoverBlob(
  file: Blob,
  fileName: string,
  zipCodepage: ZipCodepage
): Promise<Blob | null> {
  const lower = fileName.trim().toLowerCase();
  try {
    if (lower.endsWith('.epub')) {
      return await extractCoverBlobFromEpub(file);
    }
    if (lower.endsWith('.zip')) {
      const entries = await inspectZipArchive(file, zipCodepage);
      if (entries.length !== 1) return null;
      const single = entries[0]!;
      const innerBlob = await extractZipEntryBlob(file, single.entryIndex);
      if (single.format === 'epub') {
        return await extractCoverBlobFromEpub(innerBlob);
      }
      if (single.format === 'fb2') {
        return await extractCoverBlobFromFb2(innerBlob);
      }
      return null;
    }
    if (lower.endsWith('.fb2')) {
      return await extractCoverBlobFromFb2(file);
    }
    return null;
  } catch {
    return null;
  }
}
