import type { FileEntry } from '@zip.js/zip.js';
import {
  decodeArchivePath,
  normalizeArchiveSlashes,
  normalizeRelativeSegments,
  stripArchiveRoot,
} from '../archive/paths';
import { readZipEntryBlob, withZipReader } from '../archive/zipReader';
import { isExternalImageReference } from '../core/externalImages';
import type { ZipCodepage } from '@/types/book';
import { xmlAttribute, xmlLocalName } from '../xml/attributes';
import { createXmlDecoder, XML_PROLOG_BYTES } from '../xml/encoding';
import { createXmlParser } from '../xml/events';
import { extractZipEntryBlob, inspectZipArchive } from '../archive/zipArchive';
import { Fb2Binary } from '../fb2/binary';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { epubRootfilePath, opfMetaAttributes } from './epubMetadata';
import { readMetadataXml } from './metadataZip';

function resolveRelativePath(baseDir: string, relHref: string): string {
  const combined = baseDir ? `${baseDir}/${relHref}` : relHref;
  return normalizeRelativeSegments(normalizeArchiveSlashes(combined));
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
  let capture: { id: string; decoder: Fb2Binary } | undefined;
  let matchedBlob: Blob | null = null;
  // Some books place their cover binary before the reference.
  const fallbackBinaries = new Map<string, Blob>();

  function selectCover(href: string) {
    if (isExternalImageReference(href)) return;
    const id = href.trim().replace(/^#/, '');
    if (!id || coverId) return;
    coverId = id;
    matchedBlob = fallbackBinaries.get(id) ?? null;
    fallbackBinaries.clear();
  }

  const parser = new TolerantXmlStreamParser(
    {
      onOpenTag(rawName, attrs) {
        if (matchedBlob) return;
        const name = xmlLocalName(rawName);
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
            const mime = xmlAttribute(attrs, 'content-type')?.trim() || 'image/jpeg';
            capture = { id, decoder: new Fb2Binary({ id, 'content-type': mime }) };
          }
        }
      },
      onText(txt) {
        capture?.decoder.write(txt);
      },
      onCloseTag(rawName) {
        const name = xmlLocalName(rawName);
        if (name === 'coverpage') {
          inCoverpage = false;
        } else if (name === 'binary' && capture) {
          const { id, decoder: binary } = capture;
          capture = undefined;
          const asset = binary.finish('');
          if (!asset?.blob.size) return;
          if (id === coverId) matchedBlob = asset.blob;
          else if (!coverId) fallbackBinaries.set(id, asset.blob);
        }
      },
    },
    { voidTags: new Set(['image']) }
  );

  const stream = blob.stream();
  const reader = stream.getReader();
  try {
    while (!matchedBlob) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await parser.write(decoder.decode(value, { stream: true }));
      }
    }
    if (matchedBlob) {
      await reader.cancel();
    } else {
      const tail = decoder.decode();
      if (tail) await parser.write(tail);
      await parser.close();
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
      if (!href || isExternalImageReference(href)) return;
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
  return withZipReader(blob, async (reader) => {
    const entries = await reader.getEntries();
    const byLower = new Map<string, FileEntry>();
    for (const entry of entries) {
      if (!entry.directory) {
        byLower.set(entry.filename.toLowerCase(), entry);
      }
    }
    const findEntry = (p: string): FileEntry | undefined => {
      const clean = stripArchiveRoot(p);
      const decoded = decodeArchivePath(clean);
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
    return await readZipEntryBlob(coverEntry, mime);
  });
}

/**
 * Extracts only the raw cover image Blob directly from a local/uploaded `File` (`.fb2`,
 * `.fb2.zip`, `.fb3`, `.zip`, `.epub`) without keeping full chapter payloads in IndexedDB or OPFS.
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
    if (lower.endsWith('.fb3')) {
      const { readFb3Image, readFb3Package, withFb3Entries } = await import('../fb3/package');
      return await withFb3Entries(file, async (entries) => {
        const { cover } = await readFb3Package(entries, fileName);
        return cover ? readFb3Image(cover) : null;
      });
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
